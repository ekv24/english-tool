import { randomUUID } from 'node:crypto';
import { describeExpression } from './vocabulary-terms.mjs';
import { expressionKey, isReaderRecord } from './public/reader-records.js';

/** @typedef {import('./public/reader-records.js').SavedExpression} SavedExpression */
/** @typedef {import('./public/reader-records.js').ReaderRecord} ReaderRecord */
/** @typedef {Awaited<ReturnType<typeof import('./vocabulary-terms.mjs').vocabularyIndex>>} VocabularyIndex */
/** @typedef {'remembered'|'again'} Grade */
/** @typedef {'include'|'exclude'|'auto'} Preference */
/** @typedef {{id:string,lemma:string,expression:SavedExpression,showContext:boolean,priority:number,spread:number,sourceKey:string}} Card */
/** @typedef {{id:string,queue:Card[],step:number}} Session */
/** A translation changed this long after saving was edited by the reader, unless the check wrote it. Milliseconds. */
const editedAfter = 5000;

/** A saved expression after its translation was checked against its sentence. @typedef {{key:string,translation:string,lemma?:string}} Check */
/** @typedef {{type:'start', after:string|null} | {type:'answer', id:string, step:number, grade:Grade, answeredAt:number} | {type:'preference', key:string, preference:Preference} | {type:'check', checks:Check[]} | {type:'playlist', day:string} | {type:'heard', day:string, keys:string[]}} ReviewAction */

// A round ends so the reader can stop; the next one starts at once. Every new expression comes back the
// next day, so a round takes only some of them, however many are waiting.
const sessionSize = 20;
const sessionNew = 10;
const day = 86_400_000;
const intervals = [1, 3, 7, 14, 30, 60, 120];
// The day's listening set. Sixty expressions take about fifteen minutes, so half an hour plays each twice.
const playlistSize = 60;
const generalPhrases = new Set([
  'account for', 'as a result', 'as long as', 'at odds with', 'boil down to', 'break down',
  'bring about', 'carry out', 'come up with', 'cope with', 'cut down on', 'deal with',
  'draw on', 'end up', 'fall back on', 'figure out', 'follow up', 'hold up', 'in effect',
  'in practice', 'in turn', 'lay out', 'lead to', 'leave out', 'look into', 'make up',
  'narrow down', 'on the other hand', 'pan out', 'pick up', 'point out', 'put together',
  'rely on', 'rule out', 'run into', 'set out', 'set up', 'sort out', 'spell out', 'start out',
  'stem from', 'take into account', 'take on', 'think through', 'turn out', 'work out',
]);

/**
 * Moves a card along the interval ladder. Reviews happen whenever the reader has time, so a
 * card recalled after a long gap jumps to the interval it has already survived, and a card
 * forgotten after a month or more comes back in a day and then moves on to three days
 * without the extra one-day repeat that new cards get.
 * @param {number} stage @param {number} lastReviewedAt @param {number} at @param {Grade} grade
 */
export function nextStage(stage, lastReviewedAt, at, grade) {
  if (grade === 'again') return stage >= 4 ? 0 : -1;
  const next = Math.min(stage + 1, intervals.length - 1);
  if (!lastReviewedAt) return next;
  const elapsed = (at - lastReviewedAt) / day;
  const survived = intervals.findLastIndex(days => days <= elapsed);
  return Math.max(next, Math.min(survived, intervals.length - 1));
}

/**
 * The chance that an expression is in the day's listening set. It falls with the number of days the
 * expression was heard and with its review interval, and never below one in ten.
 * @param {number} days @param {number} [stage] the review stage, when the expression was reviewed
 */
export function listeningChance(days, stage) {
  const heard = days < 7 ? 1 : days < 14 ? 0.5 : days < 21 ? 0.25 : 0.1;
  const reviewed = stage === undefined ? 1 : 1 / intervals[Math.max(0, stage)];
  return Math.max(0.1, Math.min(heard, reviewed));
}

/** @param {Record<string, unknown>|undefined} check */
const lemmaOf = check => typeof check?.lemma === 'string' ? check.lemma : undefined;

/** @param {unknown} value @param {number} max */
const isLine = (value, max) => typeof value === 'string' && value.length <= max && !!value.trim();

/** @param {unknown} check */
function isCheck(check) {
  if (!check || typeof check !== 'object') return false;
  const { key, translation, lemma } = /** @type {Record<string, unknown>} */ (check);
  return typeof key === 'string' && key.startsWith('vocabulary:') && isLine(translation, 320) && (lemma === undefined || isLine(lemma, 160));
}

/** @param {unknown} value @returns {value is ReviewAction} */
export function isReviewAction(value) {
  if (!value || typeof value !== 'object' || !('type' in value)) return false;
  if (value.type === 'playlist' || value.type === 'heard') {
    if (!('day' in value) || typeof value.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.day)) return false;
    return value.type === 'playlist' || ('keys' in value && Array.isArray(value.keys) && value.keys.length <= 200 &&
      value.keys.every(key => typeof key === 'string' && key.startsWith('vocabulary:')));
  }
  if (value.type === 'check') return 'checks' in value && Array.isArray(value.checks) && value.checks.length <= 500 && value.checks.every(isCheck);
  if (value.type === 'start') return 'after' in value && (value.after === null ||
    (typeof value.after === 'string' && /^[a-f0-9-]{36}$/.test(value.after)));
  if (value.type === 'answer' && 'id' in value && 'step' in value && 'grade' in value && 'answeredAt' in value) {
    const { id, step, grade, answeredAt } = value;
    return typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) && typeof step === 'number' &&
      Number.isInteger(step) && step >= 0 && step < sessionSize && (grade === 'remembered' || grade === 'again') &&
      typeof answeredAt === 'number' && Number.isSafeInteger(answeredAt) && answeredAt > 0;
  }
  return value.type === 'preference' && 'key' in value && typeof value.key === 'string' &&
    value.key.startsWith('vocabulary:') && 'preference' in value &&
    (value.preference === 'include' || value.preference === 'exclude' || value.preference === 'auto');
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createVocabularyReview(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vocabulary_reviews (
      id TEXT PRIMARY KEY,
      stage INTEGER NOT NULL,
      last_reviewed_at INTEGER NOT NULL,
      due_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS vocabulary_preferences (
      id TEXT PRIMARY KEY,
      preference TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS vocabulary_session (
      slot INTEGER PRIMARY KEY CHECK(slot = 1),
      content TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS vocabulary_checks (
      key TEXT PRIMARY KEY,
      lemma TEXT,
      previous TEXT NOT NULL,
      checked_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS vocabulary_listening (
      id TEXT PRIMARY KEY,
      days INTEGER NOT NULL,
      last_day TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS vocabulary_playlists (
      day TEXT PRIMARY KEY,
      ids TEXT NOT NULL
    ) STRICT;
  `);
  const saved = db.prepare("SELECT key, updated_at, value FROM reader_state WHERE key LIKE 'vocabulary:%' AND value <> 'null' ORDER BY updated_at DESC, key");
  const getSession = db.prepare('SELECT content FROM vocabulary_session WHERE slot = 1');
  const saveSession = db.prepare('INSERT OR REPLACE INTO vocabulary_session (slot, content) VALUES (1, ?)');
  const getReview = db.prepare('SELECT stage, due_at, last_reviewed_at FROM vocabulary_reviews WHERE id = ?');
  const saveReview = db.prepare('INSERT OR REPLACE INTO vocabulary_reviews (id, stage, last_reviewed_at, due_at) VALUES (?, ?, ?, ?)');
  const preferences = db.prepare('SELECT id, preference FROM vocabulary_preferences');
  const setPreference = db.prepare('INSERT OR REPLACE INTO vocabulary_preferences (id, preference) VALUES (?, ?)');
  const deletePreference = db.prepare('DELETE FROM vocabulary_preferences WHERE id = ?');
  const getSaved = db.prepare('SELECT updated_at, value FROM reader_state WHERE key = ?');
  const putSaved = db.prepare('INSERT OR REPLACE INTO reader_state (key, updated_at, value) VALUES (?, ?, ?)');
  const getChecks = db.prepare('SELECT key, lemma, checked_at FROM vocabulary_checks');
  const getCheck = db.prepare('SELECT lemma FROM vocabulary_checks WHERE key = ?');
  const saveCheck = db.prepare('INSERT OR REPLACE INTO vocabulary_checks (key, lemma, previous, checked_at) VALUES (?, ?, ?, ?)');
  const deleteCheck = db.prepare('DELETE FROM vocabulary_checks WHERE key = ?');
  const copyReview = db.prepare('INSERT OR IGNORE INTO vocabulary_reviews SELECT ?, stage, last_reviewed_at, due_at FROM vocabulary_reviews WHERE id = ?');
  const copyPreference = db.prepare('INSERT OR IGNORE INTO vocabulary_preferences SELECT ?, preference FROM vocabulary_preferences WHERE id = ?');
  const copyListening = db.prepare('INSERT OR IGNORE INTO vocabulary_listening SELECT ?, days, last_day FROM vocabulary_listening WHERE id = ?');
  const getListening = db.prepare('SELECT id, days FROM vocabulary_listening');
  const heard = db.prepare(`
    INSERT INTO vocabulary_listening (id, days, last_day) VALUES (?, 1, ?)
    ON CONFLICT (id) DO UPDATE SET days = days + 1, last_day = excluded.last_day WHERE excluded.last_day > last_day
  `);
  const forgetListening = db.prepare('DELETE FROM vocabulary_listening WHERE id = ?');
  const getPlaylists = db.prepare('SELECT day, ids FROM vocabulary_playlists ORDER BY day DESC');
  const savePlaylist = db.prepare('INSERT INTO vocabulary_playlists (day, ids) VALUES (?, ?)');
  const deletePlaylists = db.prepare('DELETE FROM vocabulary_playlists WHERE day <> ?');
  /** @type {Map<string, {value:string, lemma:string|undefined, index:VocabularyIndex, term:ReturnType<typeof describeExpression>}>} */
  const terms = new Map();

  /**
   * Stores checked translations and base forms. A record's key includes its translation, so a new
   * translation is a new record; the review history and the reader's preference follow it.
   * @param {VocabularyIndex} index @param {Check[]} checks @param {number} now
   */
  function applyChecks(index, checks, now) {
    for (const { key, translation, lemma } of checks) {
      const row = getSaved.get(key);
      // The reader may have removed the expression while it was being checked.
      const expression = row && /** @type {SavedExpression|null} */ (JSON.parse(String(row.value)));
      if (!expression) continue;
      const checked = { ...expression, translation: translation.trim() };
      const newKey = expressionKey(checked);
      const before = describeExpression(expression, index, lemmaOf(getCheck.get(key)));
      if (newKey !== key) {
        const at = Math.max(now, Number(row.updated_at) + 1);
        putSaved.run(key, at, 'null');
        deleteCheck.run(key);
        const same = getSaved.get(newKey);
        if (!same || same.value === 'null') {
          putSaved.run(newKey, Math.max(at, Number(same?.updated_at ?? 0) + 1), JSON.stringify(checked));
        }
      } else if (checked.translation !== expression.translation) {
        // Keys ignore case, so a change of case alone keeps the key.
        putSaved.run(key, Math.max(now, Number(row.updated_at) + 1), JSON.stringify(checked));
      }
      saveCheck.run(newKey, lemma?.trim() ?? null, expression.translation, now);
      const after = describeExpression(checked, index, lemma?.trim());
      if (after.id !== before.id) {
        copyReview.run(after.id, before.id);
        copyPreference.run(after.id, before.id);
        copyListening.run(after.id, before.id);
      }
    }
  }

  /** @param {VocabularyIndex} index @param {ReviewAction | undefined} action @param {number} now @param {() => number} [random] */
  return function review(index, action, now, random = Math.random) {
    if (action?.type === 'check') applyChecks(index, action.checks, now);
    const checks = new Map(getChecks.all().map(row => [String(row.key), row]));
    const manual = new Map(preferences.all().map(row => [String(row.id), /** @type {Preference} */ (row.preference)]));
    /** @type {Map<string, Card>} */
    const cards = new Map();
    const sourceTerms = new Map();
    // Translations the reader changed by hand; the check rewrites records too, but at the moment it checks them.
    /** @type {Set<string>} */
    const edited = new Set();
    const senses = new Map();
    for (const row of saved.all()) {
      const value = String(row.value);
      const key = String(row.key);
      const record = /** @type {ReaderRecord} */ ([key, Number(row.updated_at), JSON.parse(value)]);
      if (!isReaderRecord(record) || !record[2] || typeof record[2] !== 'object' || !('savedAt' in record[2])) continue;
      const expression = record[2];
      const cached = terms.get(key);
      const checkedLemma = lemmaOf(checks.get(key));
      const term = cached?.value === value && cached.lemma === checkedLemma && cached.index === index
        ? cached.term : describeExpression(expression, index, checkedLemma);
      terms.set(key, { value, lemma: checkedLemma, index, term });
      sourceTerms.set(key, term);
      const updatedAt = Number(row.updated_at);
      const checkedAt = Number(checks.get(key)?.checked_at ?? NaN);
      if (updatedAt - expression.savedAt > editedAfter && !(Math.abs(updatedAt - checkedAt) <= editedAfter)) edited.add(key);
      const priority = Math.max(term.priority, generalPhrases.has(term.lemma.toLowerCase()) ? 2 : 0);
      const previous = cards.get(term.id);
      if (!previous || priority > previous.priority) {
        cards.set(term.id, { ...term, expression, showContext: false, priority, sourceKey: key });
      }
      const lemma = term.lemma.toLowerCase();
      const meanings = senses.get(lemma) ?? new Set();
      meanings.add(term.id);
      senses.set(lemma, meanings);
    }
    for (const key of terms.keys()) {
      if (!sourceTerms.has(key)) terms.delete(key);
    }
    for (const card of cards.values()) {
      card.showContext = (senses.get(card.lemma.toLowerCase())?.size ?? 0) > 1 ||
        (sourceTerms.get(card.sourceKey)?.isGlossaryTerm === true && !!card.expression.sentence);
    }

    if (action?.type === 'preference') {
      const id = sourceTerms.get(action.key)?.id;
      if (id) {
        if (action.preference === 'auto') deletePreference.run(id);
        else setPreference.run(id, action.preference);
        manual.set(id, action.preference);
      }
    }

    const stored = getSession.get()?.content;
    const session = /** @type {Session|null} */ (typeof stored === 'string' ? JSON.parse(stored) : null);
    let current = session;
    if (current) {
      const step = current.step;
      const stillAvailable = current.queue.filter((card, i) => i < step ||
        (cards.has(card.id) && manual.get(card.id) !== 'exclude'));
      if (stillAvailable.length !== current.queue.length) {
        current = { ...current, id: randomUUID(), queue: stillAvailable };
        saveSession.run(JSON.stringify(current));
      }
    }

    const info = new Map([...cards.keys()].map(id => [id, getReview.get(id)]));
    const ordered = [...cards.values()].filter(card => manual.get(card.id) !== 'exclude').map(card => ({
      card, preference: manual.get(card.id), dueAt: Number(info.get(card.id)?.due_at ?? 0),
    }));
    const comparePriority = /** @param {typeof ordered[number]} a @param {typeof ordered[number]} b */ (a, b) =>
      Number(b.preference === 'include') - Number(a.preference === 'include') ||
      b.card.priority - a.card.priority || b.card.spread - a.card.spread || b.card.expression.savedAt - a.card.expression.savedAt;

    if (action?.type === 'answer' && current && current.id === action.id && current.step === action.step) {
      const card = current.queue[current.step];
      if (card) {
        const old = info.get(card.id);
        const at = Math.min(now, Math.max(Number(old?.last_reviewed_at ?? 0), action.answeredAt));
        const stage = nextStage(Number(old?.stage ?? -1), Number(old?.last_reviewed_at ?? 0), at, action.grade);
        const due = at + intervals[Math.max(0, stage)] * day;
        saveReview.run(card.id, stage, at, due);
        // A forgotten expression is heard every day again.
        if (action.grade === 'again') forgetListening.run(card.id);
        info.set(card.id, { stage, last_reviewed_at: at, due_at: due });
        const row = ordered.find(item => item.card.id === card.id);
        if (row) row.dueAt = due;
        current = { ...current, step: current.step + 1 };
        saveSession.run(JSON.stringify(current));
      }
    }

    const due = ordered.filter(item => item.dueAt && item.dueAt <= now)
      .sort((a, b) => a.dueAt - b.dueAt || comparePriority(a, b));
    const fresh = ordered.filter(item => !item.dueAt && (item.preference === 'include' || item.card.priority > 0))
      .sort(comparePriority);
    const round = () => [...due.slice(0, sessionSize), ...fresh.slice(0, Math.min(sessionNew, Math.max(0, sessionSize - due.length)))];
    if (action?.type === 'start' && (current?.id ?? null) === action.after &&
        (!current || current.step >= current.queue.length) && due.length + fresh.length) {
      current = {
        id: randomUUID(), queue: round().map(item => item.card), step: 0,
      };
      saveSession.run(JSON.stringify(current));
    }

    if (action?.type === 'heard') {
      for (const id of new Set(action.keys.map(key => sourceTerms.get(key)?.id))) {
        if (id) heard.run(id, action.day);
      }
    }
    const playlist = action?.type === 'playlist' ? dayPlaylist(action.day) : undefined;

    /** The same set all day; expressions that were not heard yet stay for the next day. @param {string} day */
    function dayPlaylist(day) {
      const rows = new Map(ordered.filter(row => checks.has(row.card.sourceKey)).map(row => [row.card.id, row]));
      const [latest] = getPlaylists.all();
      let ids = /** @type {string[]} */ (latest ? JSON.parse(String(latest.ids)) : []);
      if (latest?.day !== day) {
        const days = new Map(getListening.all().map(row => [String(row.id), Number(row.days)]));
        const candidates = [...rows.values()].map(row => {
          const { id } = row.card;
          const stage = info.get(id)?.stage;
          return { row, id, days: days.get(id) ?? 0, chance: listeningChance(days.get(id) ?? 0, stage === undefined ? undefined : Number(stage)) };
        });
        const started = candidates.filter(item => item.days && item.chance === 1).sort((a, b) => b.days - a.days);
        const drawn = candidates.filter(item => item.chance < 1 && random() < item.chance);
        const set = [...started, ...drawn].slice(0, playlistSize);
        const waiting = new Set(ids);
        const unheard = candidates.filter(item => !item.days && item.chance === 1)
          .sort((a, b) => Number(waiting.has(b.id)) - Number(waiting.has(a.id)) || comparePriority(a.row, b.row));
        ids = [...set, ...unheard.slice(0, playlistSize - set.length)].map(item => item.id);
        if (latest) deletePlaylists.run(day);
        savePlaylist.run(day, JSON.stringify(ids));
      }
      return ids.flatMap(id => {
        const card = rows.get(id)?.card;
        if (!card) return [];
        const { text, translation, sentence } = card.expression;
        return [{ key: card.sourceKey, lemma: card.lemma, text, translation, sentence }];
      });
    }

    const available = round().length;
    const waiting = { due: due.length, fresh: fresh.length };
    const upcoming = ordered.reduce((date, row) => row.dueAt > now ? Math.min(date, row.dueAt) : date, Infinity);
    return {
      session: current && {
        id: current.id, step: current.step, total: current.queue.length,
        queue: current.queue.map(card => ({
          lemma: card.lemma, expression: card.expression, showContext: card.showContext, sourceKey: card.sourceKey,
        })),
      },
      playlist, available, waiting, nextDue: Number.isFinite(upcoming) ? upcoming : null,
      entries: Object.fromEntries([...sourceTerms].map(([key, term]) => [
        key, {
          lemma: term.lemma, preference: manual.get(term.id) ?? 'auto',
          suggested: (cards.get(term.id)?.priority ?? 0) > 0,
          dueAt: Number(info.get(term.id)?.due_at ?? 0),
          // The rung on the interval ladder, or null before the first review.
          stage: info.get(term.id) ? Number(info.get(term.id)?.stage) : null,
          checked: checks.has(key),
          edited: edited.has(key),
        },
      ])),
    };
  };
}

