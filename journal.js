const sitePath = location.pathname.replace(/\/index\.html$/, "/")
const databaseName = `press-journal:${sitePath}`
const backupFormat = "press-journal"
let database

export function localDay(date = new Date()) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

export function shiftDay(day, offset) {
  const date = new Date(`${day}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}

export function mondayOf(day) {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay()
  return shiftDay(day, -((weekday + 6) % 7))
}

export function readingStreaks(days) {
  const streaks = new Map()
  let run = 0
  let previous = ""
  for (const day of [...new Set(days)].sort()) {
    run = previous && shiftDay(previous, 1) === day ? run + 1 : 1
    streaks.set(day, run)
    previous = day
  }
  return streaks
}

export function readingStats(days, today) {
  const streaks = readingStreaks([...days].filter(day => day <= today))
  return {
    current: streaks.get(today) ?? streaks.get(shiftDay(today, -1)) ?? 0,
    longest: [...streaks.values()].reduce((longest, run) => Math.max(longest, run), 0),
    total: streaks.size
  }
}

export function safeSourceUrl(value) {
  if (!value) return ""
  try {
    const url = new URL(value)
    return ["https:", "http:"].includes(url.protocol) ? url.href : ""
  } catch {
    return ""
  }
}

function openJournal() {
  if (database) return database
  database = new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore("articles", { keyPath: "id" })
      request.result.createObjectStore("checkins", { keyPath: "day" })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  return database
}

function transactionFinished(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve
    transaction.onabort = () => reject(transaction.error ?? new Error("Transaction canceled"))
  })
}

export async function loadJournal() {
  const db = await openJournal()
  const transaction = db.transaction(["articles", "checkins"])
  const articles = transaction.objectStore("articles").getAll()
  const checkins = transaction.objectStore("checkins").getAll()
  await transactionFinished(transaction)
  return {
    articles: articles.result.sort((a, b) => b.day.localeCompare(a.day) || Date.parse(b.savedAt) - Date.parse(a.savedAt)),
    checkins: checkins.result
  }
}

export async function saveArticle(draft) {
  const db = await openJournal()
  const transaction = db.transaction(["articles", "checkins"], "readwrite")
  const now = new Date()
  const article = {
    ...draft,
    id: crypto.randomUUID(),
    day: localDay(now),
    savedAt: now.toISOString()
  }
  const checkins = transaction.objectStore("checkins")
  const existing = checkins.get(article.day)
  let stamped = false
  existing.onsuccess = () => {
    if (!existing.result) {
      checkins.add({ day: article.day, createdAt: article.savedAt })
      stamped = true
    }
    transaction.objectStore("articles").add(article)
  }
  await transactionFinished(transaction)
  return { article, stamped }
}

export async function reviewArticle(id) {
  const db = await openJournal()
  const transaction = db.transaction(["articles", "checkins"], "readwrite")
  const now = new Date()
  const day = localDay(now)
  const reviewedAt = now.toISOString()
  const articles = transaction.objectStore("articles")
  const checkins = transaction.objectStore("checkins")
  const existingArticle = articles.get(id)
  let updated
  let stamped = false
  let alreadyReviewed = false
  let rejection

  existingArticle.onsuccess = () => {
    const article = existingArticle.result
    if (!article) {
      rejection = new Error("Article not found")
      transaction.abort()
      return
    }
    if (article.day >= day) {
      rejection = new RangeError("Only previous articles can be reviewed")
      transaction.abort()
      return
    }
    const existingReviews = article.reviews ?? []
    if (existingReviews.some(entry => entry.day === day)) {
      updated = article
      alreadyReviewed = true
      return
    }
    updated = {
      ...article,
      reviews: [...existingReviews, { day, reviewedAt }].sort((a, b) => a.day.localeCompare(b.day))
    }
    const existingCheckin = checkins.get(day)
    existingCheckin.onsuccess = () => {
      if (!existingCheckin.result) {
        checkins.add({ day, createdAt: reviewedAt, kind: "review" })
        stamped = true
      }
      articles.put(updated)
    }
  }

  try {
    await transactionFinished(transaction)
  } catch (error) {
    throw rejection ?? error
  }
  return { article: updated, day, stamped, alreadyReviewed }
}

export async function updateArticle(id, draft) {
  const db = await openJournal()
  const transaction = db.transaction("articles", "readwrite")
  const articles = transaction.objectStore("articles")
  const existing = articles.get(id)
  let updated
  existing.onsuccess = () => {
    const changes = existing.result && (typeof draft === "function" ? draft(existing.result) : draft)
    if (!changes) {
      transaction.abort()
      return
    }
    updated = { ...existing.result, ...changes }
    articles.put(updated)
  }
  await transactionFinished(transaction)
  return updated
}

export async function deleteArticle(id) {
  const db = await openJournal()
  const transaction = db.transaction("articles", "readwrite")
  transaction.objectStore("articles").delete(id)
  await transactionFinished(transaction)
}

export async function exportJournal() {
  const journal = await loadJournal()
  return { format: backupFormat, version: 1, ...journal }
}

function validDay(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false
  const date = new Date(`${day}T12:00:00Z`)
  return Number.isFinite(+date) && date.toISOString().startsWith(day)
}

function validTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
}

function validQuiz(quiz) {
  return Array.isArray(quiz) && quiz.every(question => question
    && typeof question.prompt === "string" && !!question.prompt.trim()
    && Array.isArray(question.options) && question.options.length >= 2 && question.options.length <= 4
    && question.options.every(option => typeof option === "string" && !!option.trim())
    && Number.isInteger(question.answer) && question.answer >= 0 && question.answer < question.options.length)
}

function validVocabulary(vocabulary) {
  if (!Array.isArray(vocabulary)) return false
  const ids = new Set()
  for (const mark of vocabulary) {
    if (!mark || typeof mark.id !== "string" || !/^[\w-]{1,80}$/.test(mark.id) || ids.has(mark.id)
      || typeof mark.word !== "string" || !mark.word.trim() || mark.word.length > 120
      || typeof mark.meaning !== "string" || mark.meaning.length > 240
      || typeof mark.sentence !== "string" || !Number.isSafeInteger(mark.offset) || mark.offset < 0
      || !mark.sentence.startsWith(mark.word, mark.offset)
      || !Number.isSafeInteger(mark.paragraph) || mark.paragraph < 0
      || !Number.isSafeInteger(mark.start) || mark.start < mark.offset) return false
    ids.add(mark.id)
  }
  return true
}

function validReviews(reviews, articleDay) {
  if (!Array.isArray(reviews)) return false
  const days = new Set()
  for (const entry of reviews) {
    if (!entry || !validDay(entry.day) || entry.day <= articleDay
      || !validTimestamp(entry.reviewedAt) || days.has(entry.day)) return false
    days.add(entry.day)
  }
  return true
}

function validCheckin(stamp) {
  return stamp && validDay(stamp.day) && validTimestamp(stamp.createdAt)
    && (stamp.kind === undefined || stamp.kind === "read" || stamp.kind === "review")
}

function validArticle(article) {
  return article && typeof article.id === "string" && /^[\w-]{1,80}$/.test(article.id)
    && article.id !== "sample"
    && typeof article.title === "string" && !!article.title.trim() && article.title.length <= 240
    && typeof article.text === "string" && !!article.text.trim()
    && typeof article.source === "string" && article.source.length <= 120
    && typeof article.url === "string" && (!article.url || !!safeSourceUrl(article.url))
    && (article.quiz === undefined || validQuiz(article.quiz))
    && (article.vocabulary === undefined || validVocabulary(article.vocabulary))
    && validDay(article.day) && validTimestamp(article.savedAt)
    && (article.reviews === undefined || validReviews(article.reviews, article.day))
}

function addMissing(store, entries, key) {
  const request = store.getAllKeys()
  request.onsuccess = () => {
    const keys = new Set(request.result)
    for (const entry of entries) {
      if (keys.has(entry[key])) continue
      store.add(entry)
      keys.add(entry[key])
    }
  }
}

function importArticleTransfer(articles, checkins, backup) {
  const [incoming] = backup.articles
  const request = articles.get(incoming.id)
  request.onsuccess = () => {
    let article = request.result
    if (article) {
      const reviews = article.reviews ?? []
      const days = new Set(reviews.map(review => review.day))
      const missing = (incoming.reviews ?? []).filter(review => review.day > article.day && !days.has(review.day))
      if (missing.length) {
        article = { ...article, reviews: [...reviews, ...missing].sort((a, b) => a.day.localeCompare(b.day)) }
        articles.put(article)
      }
    } else {
      article = incoming
      articles.add(article)
    }
    const relatedDays = new Set([article.day, ...(article.reviews ?? []).map(review => review.day)])
    addMissing(checkins, backup.checkins.filter(stamp => relatedDays.has(stamp.day)), "day")
  }
}

function replaceEntries(store, entries) {
  const request = store.clear()
  request.onsuccess = () => {
    for (const entry of entries) store.add(entry)
  }
}

export function isJournalBackup(backup) {
  return backup?.format === backupFormat && backup.version === 1
    && Array.isArray(backup.articles) && backup.articles.every(validArticle)
    && (!backup.articleTransfer || backup.articles.length === 1)
    && Array.isArray(backup.checkins)
    && backup.checkins.every(validCheckin)
}

export async function importJournal(backup, { replace = false } = {}) {
  if (!isJournalBackup(backup) || (replace && backup.articleTransfer)) throw new TypeError("Invalid journal backup")
  const db = await openJournal()
  const transaction = db.transaction(["articles", "checkins"], "readwrite")
  const articles = transaction.objectStore("articles")
  const checkins = transaction.objectStore("checkins")
  if (replace) {
    replaceEntries(articles, backup.articles)
    replaceEntries(checkins, backup.checkins)
  } else if (backup.articleTransfer) {
    importArticleTransfer(articles, checkins, backup)
  } else {
    addMissing(articles, backup.articles, "id")
    addMissing(checkins, backup.checkins, "day")
  }
  await transactionFinished(transaction)
}
