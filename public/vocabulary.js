import { expressionKey } from './reader-records.js';
import { readerSyncStatus, stateRecords, storeState } from './sync.js';
import { initReview, reviewStatus, savedLemmas, showExample, stages } from './vocabulary-review.js';
import './listen.js';

/** @typedef {import('./reader-records.js').SavedExpression} SavedExpression */
/** @typedef {import('./vocabulary-review.js').Stage} Stage */
/** @typedef {{stage:Stage, dueAt:number}} Status */
/** @typedef {{key:string, updatedAt:number, entry:SavedExpression}} Saved */
/**
 * Saved quotes that share a dictionary form and a translation: one card, as in review.
 * @typedef {{id:string, lemma:string, translation:string, items:Saved[], status:Status|null}} Term
 */

const dateFormat = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' });

/** @param {Status} status */
function stageLine({ stage, dueAt }) {
  const label = stages.find(({ id }) => id === stage)?.label ?? '';
  if (!dueAt) return label;
  if (dueAt <= Date.now()) return label + ' · due for review';
  const midnight = /** @param {number} at */ at => new Date(at).setHours(0, 0, 0, 0);
  const days = Math.round((midnight(dueAt) - midnight(Date.now())) / 86_400_000);
  return label + ' · next review ' + (days === 0 ? 'today' : days === 1 ? 'tomorrow' : dateFormat.format(dueAt));
}

/**
 * Updates the stage line in place, so a review that moves a card does not close it.
 * @param {HTMLLIElement} card @param {Status|null} status
 */
function showStage(card, status) {
  const line = /** @type {HTMLElement} */ (card.querySelector('.vocabulary-stage'));
  const text = status ? stageLine(status) : '';
  if (line.textContent !== text) line.textContent = text;
  line.hidden = !status;
  if (status) card.dataset.stage = line.dataset.stage = status.stage;
  else delete card.dataset.stage;
}

/** @param {Term} term @param {() => void} remove @param {(translation: string) => void} edit */
function expressionCard(term, remove, edit) {
  const [{ key }] = term.items;
  const item = document.createElement('li');
  item.dataset.search = [term.lemma, ...term.items.map(saved => saved.entry.text), term.translation].join('\n').toLowerCase();
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  const word = document.createElement('span');
  word.className = 'vocabulary-expression';
  word.lang = 'en';
  word.textContent = term.lemma;
  const show = document.createElement('span');
  show.className = 'vocabulary-show';
  show.textContent = 'Show answer';
  const hide = document.createElement('span');
  hide.className = 'vocabulary-hide';
  hide.textContent = 'Hide answer';
  const head = document.createElement('span');
  head.className = 'vocabulary-term';
  const stage = document.createElement('span');
  stage.className = 'vocabulary-stage';
  head.append(word, stage);
  summary.append(head, show, hide);

  const answer = document.createElement('div');
  answer.className = 'vocabulary-answer';
  const translation = document.createElement('p');
  translation.className = 'vocabulary-translation';
  translation.lang = document.body.dataset.targetLanguage || 'en';
  translation.textContent = term.translation;
  const editor = document.createElement('form');
  editor.className = 'vocabulary-edit';
  editor.hidden = true;
  const field = document.createElement('input');
  field.type = 'text';
  field.lang = 'ru';
  field.required = true;
  field.maxLength = 320;
  field.setAttribute('aria-label', 'Translation of “' + term.lemma + '”');
  const keep = document.createElement('button');
  keep.type = 'submit';
  keep.textContent = 'Save';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  editor.append(field, keep, cancel);
  answer.append(translation, editor);
  // Every place the expression was saved from, each with a link back to the passage.
  for (const { entry: example } of term.items) {
    const figure = document.createElement('figure');
    figure.className = 'vocabulary-example';
    if (example.sentence) {
      const sentence = document.createElement('blockquote');
      sentence.lang = 'en';
      showExample(sentence, example.sentence, example.text);
      figure.append(sentence);
    }
    const source = document.createElement('a');
    source.href = example.href;
    source.textContent = example.title || 'Go to the passage';
    if (example.title) source.setAttribute('aria-label', 'Go to the passage in ' + example.title);
    const caption = document.createElement('figcaption');
    caption.append(source);
    figure.append(caption);
    answer.append(figure);
  }

  const actions = document.createElement('div');
  actions.className = 'vocabulary-actions';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Remove';
  button.setAttribute('aria-label', 'Remove “' + term.lemma + '”');
  button.addEventListener('click', remove);
  const change = document.createElement('button');
  change.type = 'button';
  change.textContent = 'Edit translation';
  change.addEventListener('click', () => {
    field.value = term.translation;
    translation.hidden = true;
    editor.hidden = false;
    field.focus();
    field.select();
  });
  cancel.addEventListener('click', () => {
    editor.hidden = true;
    translation.hidden = false;
    change.focus();
  });
  editor.addEventListener('submit', event => {
    event.preventDefault();
    const value = field.value.trim().replace(/\s+/g, ' ');
    if (!value) return;
    if (value === term.translation) return cancel.click();
    edit(value);
  });
  const controls = document.createElement('div');
  const practice = document.createElement('button');
  practice.type = 'button';
  practice.dataset.reviewPreference = key;
  practice.hidden = true;
  controls.append(practice, change, button);
  actions.append(controls);
  answer.append(actions);
  details.append(summary, answer);
  item.append(details);
  return item;
}

const progressKey = 'vocabulary-progress';
/** @typedef {Record<Stage, number>} Counts */
/** @returns {Counts} */
const noCounts = () => ({ learned: 0, reinforcing: 0, learning: 0, new: 0, out: 0 });
/** Stages whose change the panel reports: the ones that mean progress. */
const tracked = new Set(['learned', 'reinforcing']);

function localDay() {
  const now = new Date();
  return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
}

/**
 * The stage bar above the list. It grows when the page opens, moves when a review changes a stage,
 * and counts the change since this browser's first visit of the day. A stage in the legend filters the list.
 * @param {(stage: Stage|'') => void} onFilter
 */
function progressPanel(onFilter) {
  const element = document.createElement('section');
  element.className = 'vocabulary-progress';
  element.setAttribute('aria-label', 'Learning progress');
  element.hidden = true;
  const bar = document.createElement('div');
  bar.className = 'progress-bar';
  bar.setAttribute('role', 'img');
  const legend = document.createElement('ul');
  legend.className = 'progress-legend';
  legend.setAttribute('role', 'list');
  const about = document.createElement('p');
  about.className = 'progress-about';
  about.hidden = true;
  element.append(bar, legend, about);
  /** @type {Stage|''} */
  let selected = '';
  /** @type {Counts|null} */
  let shown = null;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const parts = stages.map(stage => {
    const segment = document.createElement('span');
    segment.dataset.stage = stage.id;
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.stageFilter = stage.id;
    button.setAttribute('aria-pressed', 'false');
    const swatch = document.createElement('span');
    swatch.className = 'progress-swatch';
    swatch.dataset.stage = stage.id;
    const name = document.createElement('span');
    name.textContent = stage.label;
    const value = document.createElement('strong');
    name.className = 'progress-name';
    const delta = document.createElement('span');
    delta.className = 'progress-delta';
    button.append(swatch, name, value, delta);
    button.addEventListener('click', () => {
      selected = selected === stage.id ? '' : stage.id;
      for (const part of parts) part.button.setAttribute('aria-pressed', String(part.stage.id === selected));
      about.textContent = stages.find(({ id }) => id === selected)?.about ?? '';
      about.hidden = !selected;
      onFilter(selected);
    });
    item.append(button);
    bar.append(segment);
    legend.append(item);
    return { stage, segment, item, button, value, delta };
  });

  /** Counts a figure up from its old value. @param {HTMLElement} target @param {number} from @param {number} to */
  function tween(target, from, to) {
    if (from === to || reduced.matches) { target.textContent = String(to); return; }
    const started = performance.now();
    const step = /** @param {number} at */ at => {
      const t = Math.min(1, (at - started) / 900);
      target.textContent = String(Math.round(from + (to - from) * (1 - (1 - t) ** 3)));
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /** @param {Counts|null} counts null while the server has not reported any stage */
  function render(counts) {
    const total = counts ? Object.values(counts).reduce((sum, n) => sum + n, 0) : 0;
    element.hidden = !counts || !total;
    if (!counts || !total) return;
    /** @type {{day:string, base:Counts, last:Counts}|null} */
    let memory = null;
    try { memory = JSON.parse(localStorage.getItem(progressKey) ?? 'null'); } catch { /* Start afresh. */ }
    const today = localDay();
    const base = memory?.day === today ? memory.base : memory?.last ?? counts;
    try { localStorage.setItem(progressKey, JSON.stringify({ day: today, base, last: counts })); }
    catch { /* The bar still shows; it only forgets what it showed. */ }
    // The bar grows on every visit, and later moves from what it showed to the new counts.
    const from = shown ?? noCounts();
    shown = counts;
    const before = Object.values(from).reduce((sum, n) => sum + (n ?? 0), 0);
    /** Each part's share of the bar, less the gap after it. @param {number} count @param {number} whole */
    const width = (count, whole) => whole && count ? 'max(4px, calc(' + (count / whole * 100).toFixed(3) + '% - 2px))' : '0px';
    for (const { stage, segment, item, value, delta } of parts) {
      const count = counts[stage.id];
      segment.style.width = width(from[stage.id] ?? 0, before);
      segment.hidden = !count && !from[stage.id];
      segment.title = stage.label + ': ' + count + ' · ' + Math.round(count / total * 100) + '%';
      item.hidden = !count && stage.id !== 'learned' && stage.id !== selected;
      tween(value, from[stage.id] ?? 0, count);
      const change = count - (base[stage.id] ?? count);
      // A narrow screen keeps the sign and number and drops the word.
      const when = document.createElement('span');
      when.className = 'progress-when';
      when.textContent = ' today';
      if (tracked.has(stage.id) && change) delta.replaceChildren((change > 0 ? '+' : '−') + Math.abs(change), when);
      else delta.replaceChildren();
    }
    bar.setAttribute('aria-label', parts.filter(({ stage }) => counts[stage.id])
      .map(({ stage }) => stage.label + ' ' + counts[stage.id]).join(', '));
    // Lay the old widths out first, so the bar grows to the new ones.
    void bar.offsetWidth;
    for (const { stage, segment } of parts) segment.style.width = width(counts[stage.id], total);
  }

  return { element, render };
}

const vocabulary = document.querySelector('[data-vocabulary]');
const count = document.querySelector('[data-word-count]');

/** @param {Element} container @param {Element} status */
function initVocabulary(container, status) {
  const list = document.createElement('ul');
  list.className = 'vocabulary-list';
  list.setAttribute('role', 'list');
  const empty = document.createElement('p');
  empty.className = 'vocabulary-empty';
  const heading = container.closest('main')?.querySelector('h1');
  if (heading) heading.tabIndex = -1;
  const search = document.createElement('div');
  search.className = 'vocabulary-search';
  const searchLabel = document.createElement('label');
  searchLabel.htmlFor = 'vocabulary-filter';
  searchLabel.textContent = 'Find a saved expression';
  const filter = document.createElement('input');
  filter.type = 'search';
  filter.id = 'vocabulary-filter';
  filter.placeholder = 'English or Russian';
  filter.autocomplete = 'off';
  filter.spellcheck = false;
  search.append(searchLabel, filter);
  const undo = document.createElement('div');
  undo.className = 'vocabulary-undo';
  undo.setAttribute('role', 'status');
  undo.hidden = true;
  const undoText = document.createElement('span');
  const undoButton = document.createElement('button');
  undoButton.type = 'button';
  undoButton.textContent = 'Undo';
  undo.append(undoText, undoButton);
  /** @type {{key:string, entry:SavedExpression}[]} */
  let removed = [];
  let undoTimer = 0;
  undoButton.addEventListener('click', () => {
    try { for (const { key, entry } of removed) storeState(key, entry); }
    catch { undoText.textContent = 'Couldn’t restore the expression.'; return; }
    removed = [];
    undo.hidden = true;
    refresh();
  });
  /** @param {string} text @param {{key:string, entry:SavedExpression}[]} items */
  function offerUndo(text, items) {
    removed = items;
    undoText.textContent = text;
    undo.hidden = false;
    clearTimeout(undoTimer);
    undoTimer = window.setTimeout(() => { undo.hidden = true; removed = []; }, 10_000);
  }
  container.replaceChildren(search, undo, empty, list);
  /** @type {Stage|''} */
  let stageFilter = '';
  const progress = progressPanel(stage => {
    stageFilter = stage;
    applyFilter();
  });
  status.after(progress.element);
  let total = 0;
  function applyFilter() {
    const query = filter.value.trim().toLowerCase();
    let shown = 0;
    for (const item of list.children) {
      if (!(item instanceof HTMLElement)) continue;
      item.hidden = (Boolean(query) && !item.dataset.search?.includes(query)) ||
        (Boolean(stageFilter) && item.dataset.stage !== stageFilter);
      if (!item.hidden) shown++;
    }
    const base = total ? total + (total === 1 ? ' saved expression' : ' saved expressions') : '';
    const text = query || stageFilter ? shown + ' of ' + base : base;
    const extra = readerSyncStatus === 'unavailable' ? (text ? text + ' · Sync unavailable' : 'Sync unavailable') : text;
    if (status.textContent !== extra) status.textContent = extra;
  }
  filter.addEventListener('input', applyFilter);
  /** @type {Map<string, {card: HTMLLIElement, version: string}>} */
  const cards = new Map();
  const renderReview = document.querySelector('.review-session') ? initReview(list) : () => {};

  function refresh() {
    try {
      const saved = stateRecords('vocabulary:')
        .flatMap(([key, updatedAt, entry]) => entry && typeof entry === 'object' && 'savedAt' in entry ? [{ key, updatedAt, entry }] : [])
        .sort((a, b) => b.entry.savedAt - a.entry.savedAt);
      // The server knows each quote's dictionary form; until it answers, a quote stands for itself.
      const lemmas = savedLemmas();
      /** @type {Map<string, Term>} */
      const terms = new Map();
      for (const item of saved) {
        const lemma = lemmas[item.key] ?? item.entry.text;
        const translation = item.entry.translation;
        const id = JSON.stringify([lemma.toLowerCase(), translation.toLowerCase()]);
        const term = terms.get(id);
        if (term) term.items.push(item);
        else terms.set(id, { id, lemma, translation, items: [item], status: null });
      }
      // Quotes of one card share a review history; a quote saved since the last sync is new.
      const reported = [...terms.values()].some(term => term.items.some(({ key }) => reviewStatus(key)));
      /** @type {Counts|null} */
      const counts = reported ? noCounts() : null;
      for (const term of terms.values()) {
        if (!counts) break;
        term.status = term.items.map(({ key }) => reviewStatus(key)).find(Boolean) ?? { stage: 'new', dueAt: 0 };
        counts[term.status.stage]++;
      }
      for (const [id, { card }] of cards) {
        if (terms.has(id)) continue;
        card.remove();
        cards.delete(id);
      }
      let next = list.firstElementChild;
      for (const term of terms.values()) {
        const { id } = term;
        const version = JSON.stringify([term.lemma, term.items.map(item => [item.key, item.updatedAt])]);
        const previous = cards.get(id);
        let card = previous?.card;
        if (!card || previous?.version !== version) {
          card = expressionCard(term, () => {
            try { for (const { key } of term.items) storeState(key, null); }
            catch {
              status.textContent = 'Couldn’t remove the expression. Try again.';
              return;
            }
            offerUndo('Removed “' + term.lemma + '”.', term.items.map(({ key, entry }) => ({ key, entry })));
            const neighbor = cards.get(id)?.card;
            const focus = (neighbor?.nextElementSibling ?? neighbor?.previousElementSibling)?.querySelector('summary');
            refresh();
            (focus ?? heading)?.focus();
          }, translation => {
            const nextId = JSON.stringify([term.lemma.toLowerCase(), translation.toLowerCase()]);
            try {
              for (const { key, entry } of term.items) {
                const changed = { ...entry, translation };
                const nextKey = expressionKey(changed);
                if (nextKey !== key) storeState(key, null);
                storeState(nextKey, changed);
              }
            } catch {
              status.textContent = 'Couldn’t save the translation. Try again.';
              return;
            }
            refresh();
            const edited = cards.get(nextId)?.card;
            edited?.querySelector('details')?.setAttribute('open', '');
            edited?.querySelector('summary')?.focus();
          });
          if (previous) {
            if (next === previous.card) next = card;
            previous.card.replaceWith(card);
          }
          cards.set(id, { card, version });
        }
        showStage(card, term.status);
        if (card !== next) list.insertBefore(card, next);
        next = card.nextElementSibling;
      }
      const size = terms.size;
      total = size;
      progress.render(counts);
      search.hidden = size < 8;
      applyFilter();
      empty.textContent = {
        loading: 'Checking for saved expressions…',
        synced: 'Save an expression from a translation to practise recalling it here.',
        unavailable: 'Open Vocabulary again when the reader server is reachable.',
      }[readerSyncStatus];
      empty.hidden = size > 0;
      list.hidden = size === 0;
      renderReview();
    } catch {
      status.textContent = 'Saved expressions are unavailable in this browser.';
      empty.hidden = true;
      list.hidden = true;
    }
  }
  refresh();
  window.addEventListener('readerstatechange', refresh);
  window.addEventListener('readersyncstatus', refresh);
  // New dictionary forms arrive with the review snapshot.
  window.addEventListener('vocabularyreviewchange', refresh);
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
}

if (vocabulary && count) initVocabulary(vocabulary, count);
