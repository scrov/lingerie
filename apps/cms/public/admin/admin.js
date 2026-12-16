// Administration du site Lingerie & Maillots Christine. JS simple, sans compilation.
// Parle à /api/admin/* du même Worker avec un jeton Bearer.

import { cleanHtml } from './clean-html.js';

const TOKEN_KEY = 'lingerie-cms-token';
const state = { token: readToken(), siteUrl: '' };
const app = document.getElementById('app');

// ---------- utilitaires ----------

function readToken() {
  try {
    return sessionStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}
function saveToken(token) {
  state.token = token;
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* stockage indisponible : le jeton reste en mémoire pour cet onglet */
  }
}

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = Boolean(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

class ApiError extends Error {
  constructor(message, info) {
    super(message);
    this.info = info || {};
  }
}

async function api(method, path, body, extraHeaders = {}) {
  const headers = { Authorization: `Bearer ${state.token}`, ...extraHeaders };
  let payload;
  if (body instanceof Blob) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, { method, headers, body: payload });
  } catch {
    throw new ApiError('Erreur réseau. Vérifiez votre connexion et réessayez.');
  }
  if (res.status === 401) {
    saveToken('');
    if (path !== '/api/admin/me') render();
    throw new ApiError('Ce jeton a été refusé. Entrez-le de nouveau.');
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.error?.message || `La requête a échoué (${res.status})`, data?.error);
  return data;
}

function toast(message, kind = 'ok') {
  const el = h('div', { class: `toast ${kind === 'error' ? 'error' : ''}` }, message);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 6000 : 2800);
}

function slugify(s) {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

const dateFmt = new Intl.DateTimeFormat('fr-CA', { dateStyle: 'medium' });
const formatDate = (iso) => (iso ? dateFmt.format(new Date(iso)) : '');

/** ISO UTC -> valeur pour <input type="datetime-local"> dans le fuseau du navigateur. */
function toLocalInput(iso) {
  const d = iso ? new Date(iso) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Les chemins « /uploads/… » appartiennent au site public ; on les affiche via site_url dans l’admin. */
function displayUrl(u) {
  if (u && u.startsWith('/') && !u.startsWith('//') && state.siteUrl) return state.siteUrl + u;
  return u;
}
function absolutize(html) {
  if (!state.siteUrl) return html;
  return html.replace(/(src|href)="\/(?!\/)/g, `$1="${state.siteUrl}/`);
}
function relativize(html) {
  if (!state.siteUrl) return html;
  return html.split(`="${state.siteUrl}/`).join('="/');
}

function field(label, input, hint) {
  return h('label', null, h('span', null, label, hint ? h('span', { class: 'hint' }, ` · ${hint}`) : null), input);
}

let groupId = 0;
/**
 * Like field(), but for composite widgets (rich editor, image picker). A <label> would forward every
 * click inside it to its first form control — the toolbar's style menu — and the text area could never get focus.
 */
function group(label, widget, hint) {
  const id = `group-${++groupId}`;
  return h('div', { class: 'field-group', role: 'group', 'aria-labelledby': id },
    h('span', { id, class: 'field-label' }, label, hint ? h('span', { class: 'hint' }, ` · ${hint}`) : null), widget);
}

/** Affiche une erreur d’API au-dessus du formulaire et signale le champ en cause. */
function showFormError(form, err) {
  form.querySelector('.alert')?.remove();
  form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
  const fieldName = err?.info?.details?.field;
  const input = fieldName ? form.querySelector(`[name="${CSS.escape(fieldName)}"]`) : null;
  if (input) {
    input.setAttribute('aria-invalid', 'true');
    input.focus();
  }
  form.prepend(h('div', { class: 'alert', role: 'alert' }, err.message || String(err)));
  form.querySelector('.alert').scrollIntoView({ block: 'center', behavior: 'smooth' });
}

async function busy(button, fn) {
  button.disabled = true;
  try {
    return await fn();
  } finally {
    button.disabled = false;
  }
}

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

async function uploadFile(file) {
  return api('POST', '/api/admin/media', file, {
    'Content-Type': file.type || 'application/octet-stream',
    'X-Filename': encodeURIComponent(file.name),
  });
}

const IMAGE_TYPES = 'image/jpeg,image/png,image/webp,image/avif,image/gif';

// ---------- composants ----------

/** Choix d’une image dans la médiathèque (ou téléversement). Résout avec l’objet média, ou null. */
async function pickMedia() {
  const { data } = await api('GET', '/api/admin/media');
  return new Promise((resolve) => {
    let picked = null;
    const fileInput = h('input', { type: 'file', accept: IMAGE_TYPES, hidden: true });
    const uploadBtn = h('button', { type: 'button', onclick: () => fileInput.click() }, 'Téléverser une image');
    fileInput.addEventListener('change', () => busy(uploadBtn, async () => {
      const file = fileInput.files[0];
      if (!file) return;
      try {
        picked = await uploadFile(file);
        dialog.close();
      } catch (err) {
        toast(err.message, 'error');
      }
    }));
    const dialog = h('dialog', null,
      h('div', { class: 'card-head' }, h('h2', null, 'Choisir une image'),
        h('div', { class: 'row' }, uploadBtn, fileInput, h('button', { type: 'button', class: 'icon', onclick: () => dialog.close() }, 'Fermer'))),
      h('div', { class: 'card-body' }, data.length
        ? h('div', { class: 'media-grid' }, data.map((m) =>
            h('div', { class: 'tile' }, h('button', { class: 'pick', type: 'button', onclick: () => { picked = m; dialog.close(); } },
              h('img', { src: m.url, alt: m.alt || m.filename, loading: 'lazy' }),
              h('div', { class: 'meta' }, h('span', { class: 'name' }, m.filename))))))
        : h('div', { class: 'empty' }, 'La médiathèque est vide. Téléversez une première image.')),
    );
    dialog.addEventListener('close', () => { dialog.remove(); resolve(picked); });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** Champ URL d’image avec aperçu et bouton « Choisir ». */
function imageField(name, label, value, hint) {
  const input = h('input', { name, value: value || '', placeholder: 'https://… ou /uploads/…' });
  const preview = h('div', { class: 'image-preview' });
  const draw = () => {
    const u = input.value.trim();
    preview.replaceChildren(u ? h('img', { src: displayUrl(u), alt: '' }) : h('span', { class: 'muted' }, 'Aucune image'));
  };
  input.addEventListener('change', draw);
  draw();
  const wrap = h('div', { class: 'image-field' },
    preview,
    h('div', { class: 'image-field-controls' },
      input,
      h('div', { class: 'row' },
        h('button', { type: 'button', onclick: async () => { const m = await pickMedia(); if (m) { input.value = m.url; draw(); } } }, 'Choisir'),
        h('button', { type: 'button', onclick: () => { input.value = ''; draw(); } }, 'Retirer'))));
  return { el: group(label, wrap, hint), get value() { return input.value.trim(); } };
}

/** Éditeur de texte enrichi minimal : titres, gras, italique, listes, liens, images, citation, source HTML. */
function richEditor(name, initialHtml) {
  const area = h('div', { class: 'rte-content', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', 'data-name': name });
  const source = h('textarea', { class: 'rte-source tall', name, hidden: true, spellcheck: 'false' });
  area.innerHTML = absolutize(initialHtml || '');
  let sourceMode = false;

  const cmd = (command, value = null) => {
    area.focus();
    document.execCommand(command, false, value);
  };
  const btn = (label, title, onclick) =>
    h('button', { type: 'button', class: 'icon', title, 'aria-label': title, onmousedown: (e) => e.preventDefault(), onclick }, label);

  const block = h('select', { 'aria-label': 'Style du paragraphe', onchange: () => { cmd('formatBlock', block.value); block.value = 'p'; } },
    h('option', { value: 'p' }, 'Paragraphe'), h('option', { value: 'h2' }, 'Titre'), h('option', { value: 'h3' }, 'Sous-titre'), h('option', { value: 'blockquote' }, 'Citation'));

  const toolbar = h('div', { class: 'rte-toolbar' },
    block,
    btn(h('strong', null, 'G'), 'Gras', () => cmd('bold')),
    btn(h('em', null, 'I'), 'Italique', () => cmd('italic')),
    btn('• Liste', 'Liste à puces', () => cmd('insertUnorderedList')),
    btn('1. Liste', 'Liste numérotée', () => cmd('insertOrderedList')),
    btn('Lien', 'Insérer un lien', () => {
      const href = prompt('Adresse du lien (https://…, /page/…, tel:…, mailto:…)');
      if (href) cmd('createLink', href.trim());
    }),
    btn('Image', 'Insérer une image', async () => {
      const sel = window.getSelection();
      const range = sel && sel.rangeCount && area.contains(sel.anchorNode) ? sel.getRangeAt(0) : null;
      const m = await pickMedia();
      if (!m) return;
      area.focus();
      if (range) { sel.removeAllRanges(); sel.addRange(range); }
      document.execCommand('insertHTML', false, `<img src="${m.url}" alt="${(m.alt || '').replace(/"/g, '&quot;')}">`);
    }),
    btn('Effacer', 'Retirer la mise en forme', () => cmd('removeFormat')),
    h('span', { class: 'spacer' }),
    btn('HTML', 'Voir / modifier le code HTML', () => {
      sourceMode = !sourceMode;
      if (sourceMode) {
        source.value = relativize(cleanHtml(area.innerHTML));
        area.hidden = true;
        source.hidden = false;
        toolbar.classList.add('source-mode');
      } else {
        area.innerHTML = absolutize(cleanHtml(source.value));
        source.hidden = true;
        area.hidden = false;
        toolbar.classList.remove('source-mode');
      }
    }),
  );

  area.addEventListener('paste', (e) => {
    e.preventDefault();
    const html = e.clipboardData.getData('text/html');
    const text = e.clipboardData.getData('text/plain');
    const clean = html
      ? cleanHtml(html)
      : text.split(/\n{2,}/).map((p) => `<p>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>`).join('');
    document.execCommand('insertHTML', false, clean);
  });

  return {
    el: h('div', { class: 'rte' }, toolbar, area, source),
    get value() {
      return relativize(cleanHtml(sourceMode ? source.value : area.innerHTML));
    },
  };
}

// ---------- mise en page ----------

const NAV = [
  ['#/pages', 'Pages'],
  ['#/blogue', 'Blogue'],
  ['#/medias', 'Médias'],
  ['#/reglages', 'Réglages'],
  ['#/confidentialite', 'Confidentialité'],
  ['#/infolettre', 'Infolettre'],
];

function shell(content) {
  const current = '#/' + (location.hash.replace(/^#\/?/, '').split('/')[0] || 'pages');
  return h(
    'div',
    { class: 'shell' },
    h(
      'aside',
      { class: 'sidebar' },
      h('div', { class: 'brand' }, 'Lingerie Christine', h('small', null, 'Gestion du contenu')),
      h('nav', { class: 'nav' }, NAV.map(([href, label]) => h('a', { href, 'aria-current': href === current ? 'page' : null }, label))),
      h('div', { class: 'spacer' }),
      state.siteUrl ? h('a', { class: 'btn icon', href: state.siteUrl, target: '_blank', rel: 'noopener' }, 'Voir le site') : null,
      h('button', { class: 'icon', onclick: () => { saveToken(''); render(); } }, 'Se déconnecter'),
    ),
    h('main', null, content),
  );
}

function head(title, crumb, ...actions) {
  return h(
    'div',
    { class: 'page-head' },
    h('div', null, crumb ? h('div', { class: 'crumb' }, crumb) : null, h('h1', null, title)),
    h('div', { class: 'row' }, actions),
  );
}

function deleteButton(label, confirmText, path, after) {
  return h('button', { type: 'button', class: 'danger', onclick: async (e) => {
    if (!confirm(confirmText)) return;
    await busy(e.currentTarget, async () => {
      try { await api('DELETE', path); toast('Supprimé'); go(after); }
      catch (err) { toast(err.message, 'error'); }
    });
  } }, label);
}

const STATUS_LABEL = { draft: 'brouillon', published: 'publié' };

// ---------- connexion ----------

function loginView() {
  const input = h('input', { type: 'password', name: 'token', autocomplete: 'current-password', required: true, placeholder: 'Jeton d’administration' });
  const button = h('button', { class: 'primary', type: 'submit' }, 'Se connecter');
  const form = h(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        await busy(button, async () => {
          saveToken(input.value.trim());
          try {
            await api('GET', '/api/admin/me');
            render();
          } catch (err) {
            saveToken('');
            showFormError(form, err);
          }
        });
      },
    },
    h('h1', null, 'Lingerie & Maillots Christine'),
    h('p', { class: 'muted' }, 'Gestion du contenu du site. Entrez le jeton d’administration (secret ADMIN_TOKEN du Worker).'),
    field('Jeton', input),
    button,
  );
  return h('div', { class: 'login' }, h('div', { class: 'card' }, h('div', { class: 'card-body' }, form)));
}

// ---------- pages ----------

const SECTION_LABELS = { '': 'Hors menu', produits: 'Produits', equipe: 'Notre équipe', legal: 'Pages légales (pied de page)' };

async function pagesView() {
  const { data } = await api('GET', '/api/admin/pages');
  const groups = new Map();
  for (const p of data) {
    const key = p.nav_section || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const body = data.length
    ? [...groups.entries()].map(([section, pages]) =>
        h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h2', null, SECTION_LABELS[section] ?? section), h('span', { class: 'muted' }, section ? `menu « ${section} »` : '')),
          h('table', null, h('tbody', null, pages.map((p) =>
            h('tr', { tabindex: 0, onclick: () => go(`#/pages/${p.id}`), onkeydown: (e) => e.key === 'Enter' && go(`#/pages/${p.id}`) },
              h('td', { class: 'thumb-cell' }, p.hero_image ? h('img', { class: 'thumb', src: displayUrl(p.hero_image), alt: '', loading: 'lazy' }) : h('div', { class: 'thumb' })),
              h('td', null, h('strong', null, p.title), h('div', { class: 'muted' }, `/page/${p.slug}`)),
              h('td', { class: 'hide-sm num' }, p.nav_section ? `#${p.position}` : ''),
              h('td', { class: 'num' }, h('span', { class: `badge ${p.status}` }, STATUS_LABEL[p.status]))))))))
    : h('div', { class: 'card' }, h('div', { class: 'empty' }, 'Aucune page pour l’instant.'));
  return [head('Pages', null, h('a', { class: 'btn primary', href: '#/pages/nouvelle' }, 'Nouvelle page')), body];
}

async function pageEditView(id) {
  const isNew = id === 'nouvelle';
  const p = isNew
    ? { title: '', slug: '', body: '', excerpt: '', hero_image: '', seo_description: '', nav_section: '', nav_label: '', position: 0, status: 'draft' }
    : await api('GET', `/api/admin/pages/${id}`);
  let slugTouched = !isNew;
  const title = h('input', { name: 'title', value: p.title, required: true, maxlength: 200 });
  const slug = h('input', { name: 'slug', value: p.slug, maxlength: 120, placeholder: 'déduit du titre' });
  title.addEventListener('input', () => { if (!slugTouched) slug.value = slugify(title.value); });
  slug.addEventListener('input', () => { slugTouched = true; });
  const status = h('select', { name: 'status' }, h('option', { value: 'draft' }, 'Brouillon'), h('option', { value: 'published' }, 'Publiée'));
  status.value = p.status;
  const section = h('input', { name: 'nav_section', value: p.nav_section, list: 'sections', placeholder: 'vide = hors menu' });
  const sections = h('datalist', { id: 'sections' }, h('option', { value: 'produits' }, 'Produits'), h('option', { value: 'equipe' }, 'Notre équipe'),
    h('option', { value: 'legal' }, 'Pages légales (pied de page)'));
  const navLabel = h('input', { name: 'nav_label', value: p.nav_label, maxlength: 100, placeholder: 'par défaut : le titre' });
  const position = h('input', { type: 'number', name: 'position', value: p.position, step: 1 });
  const hero = imageField('hero_image', 'Image d’en-tête', p.hero_image);
  const excerpt = h('textarea', { name: 'excerpt', maxlength: 500, rows: 3 });
  excerpt.value = p.excerpt;
  const seo = h('input', { name: 'seo_description', value: p.seo_description, maxlength: 300, placeholder: 'par défaut : le résumé' });
  const editor = richEditor('body', p.body);

  const save = h('button', { class: 'primary', type: 'submit' }, isNew ? 'Créer la page' : 'Enregistrer');
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    busy(save, async () => {
      try {
        const payload = {
          title: title.value, slug: slug.value.trim() || undefined, status: status.value,
          nav_section: section.value.trim(), nav_label: navLabel.value, position: Number(position.value || 0),
          hero_image: hero.value, excerpt: excerpt.value, seo_description: seo.value, body: editor.value,
        };
        const saved = isNew ? await api('POST', '/api/admin/pages', payload) : await api('PUT', `/api/admin/pages/${p.id}`, payload);
        toast(isNew ? 'Page créée' : 'Enregistré');
        go(`#/pages/${saved.id}`);
      } catch (err) { showFormError(form, err); }
    });
  } },
    h('div', { class: 'card' }, h('div', { class: 'card-body grid' },
      field('Titre', title), field('Adresse', slug, 'la page sera à /page/…'),
      h('div', { class: 'full' }, group('Contenu', editor.el)))),
    h('div', { class: 'card' }, h('div', { class: 'card-body grid' },
      h('div', { class: 'full' }, hero.el),
      field('Résumé', excerpt, 'affiché dans les listes ; par défaut le début du contenu'),
      field('Description pour Google', seo, '160 caractères idéalement'))),
    h('div', { class: 'card' }, h('div', { class: 'card-body grid grid-3' },
      field('Statut', status), field('Menu', section, 'produits, equipe, legal…'), sections,
      field('Libellé dans le menu', navLabel), field('Ordre dans le menu', position, 'plus petit = plus haut'))),
    h('div', { class: 'sticky-actions' },
      isNew ? h('span') : h('div', { class: 'row' },
        deleteButton('Supprimer', `Supprimer la page « ${p.title} » ? Cette action est définitive.`, `/api/admin/pages/${p.id}`, '#/pages'),
        p.status === 'published' && state.siteUrl ? h('a', { class: 'btn', href: `${state.siteUrl}/page/${p.slug}`, target: '_blank', rel: 'noopener' }, 'Voir') : null),
      save));
  return [head(isNew ? 'Nouvelle page' : p.title, h('a', { href: '#/pages' }, 'Pages')), form];
}

// ---------- blogue ----------

async function postsView() {
  const { data } = await api('GET', '/api/admin/posts');
  const body = data.length
    ? h('table', null,
        h('thead', null, h('tr', null, h('th', null, ''), h('th', null, 'Titre'), h('th', { class: 'hide-sm' }, 'Catégorie'), h('th', null, 'Date'), h('th', { class: 'num' }, 'Statut'))),
        h('tbody', null, data.map((p) => h('tr', { tabindex: 0, onclick: () => go(`#/blogue/${p.id}`), onkeydown: (e) => e.key === 'Enter' && go(`#/blogue/${p.id}`) },
          h('td', { class: 'thumb-cell' }, p.cover_image ? h('img', { class: 'thumb', src: displayUrl(p.cover_image), alt: '', loading: 'lazy' }) : h('div', { class: 'thumb' })),
          h('td', null, h('strong', null, p.title), h('div', { class: 'muted' }, `/blog/${p.slug}`)),
          h('td', { class: 'hide-sm' }, p.category || '—'),
          h('td', null, formatDate(p.published_at)),
          h('td', { class: 'num' }, p.scheduled ? h('span', { class: 'badge star' }, 'programmé') : h('span', { class: `badge ${p.status}` }, STATUS_LABEL[p.status]))))))
    : h('div', { class: 'empty' }, 'Aucun article pour l’instant.');
  return [head('Blogue', null, h('a', { class: 'btn primary', href: '#/blogue/nouveau' }, 'Nouvel article')), h('div', { class: 'card' }, body)];
}

async function postEditView(id) {
  const isNew = id === 'nouveau';
  const [p, list] = await Promise.all([
    isNew
      ? { title: '', slug: '', body: '', excerpt: '', cover_image: '', category: 'Actualités', category_slug: 'actualites-', seo_description: '', status: 'draft', published_at: new Date().toISOString() }
      : api('GET', `/api/admin/posts/${id}`),
    api('GET', '/api/admin/posts'),
  ]);
  const categories = [...new Set(list.data.map((x) => x.category).filter(Boolean))];
  let slugTouched = !isNew;
  const title = h('input', { name: 'title', value: p.title, required: true, maxlength: 200 });
  const slug = h('input', { name: 'slug', value: p.slug, maxlength: 160, placeholder: 'déduit du titre' });
  title.addEventListener('input', () => { if (!slugTouched) slug.value = slugify(title.value); });
  slug.addEventListener('input', () => { slugTouched = true; });
  const status = h('select', { name: 'status' }, h('option', { value: 'draft' }, 'Brouillon'), h('option', { value: 'published' }, 'Publié'));
  status.value = p.status;
  const date = h('input', { type: 'datetime-local', name: 'published_at', value: toLocalInput(p.published_at), required: true });
  const category = h('input', { name: 'category', value: p.category, list: 'categories', maxlength: 100 });
  const categoryList = h('datalist', { id: 'categories' }, categories.map((c) => h('option', { value: c })));
  const cover = imageField('cover_image', 'Image de couverture', p.cover_image);
  const excerpt = h('textarea', { name: 'excerpt', maxlength: 500, rows: 3 });
  excerpt.value = p.excerpt;
  const seo = h('input', { name: 'seo_description', value: p.seo_description, maxlength: 300, placeholder: 'par défaut : le résumé' });
  const editor = richEditor('body', p.body);

  const save = h('button', { class: 'primary', type: 'submit' }, isNew ? 'Créer l’article' : 'Enregistrer');
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    busy(save, async () => {
      try {
        const payload = {
          title: title.value, slug: slug.value.trim() || undefined, status: status.value,
          published_at: new Date(date.value).toISOString(), category: category.value.trim(),
          cover_image: cover.value, excerpt: excerpt.value, seo_description: seo.value, body: editor.value,
        };
        // Garde l’adresse de catégorie existante (p. ex. « actualites- » de l’ancien site) si le nom n’a pas changé.
        if (!isNew && category.value.trim() === p.category) payload.category_slug = p.category_slug;
        const saved = isNew ? await api('POST', '/api/admin/posts', payload) : await api('PUT', `/api/admin/posts/${p.id}`, payload);
        toast(isNew ? 'Article créé' : 'Enregistré');
        go(`#/blogue/${saved.id}`);
      } catch (err) { showFormError(form, err); }
    });
  } },
    h('div', { class: 'card' }, h('div', { class: 'card-body grid' },
      field('Titre', title), field('Adresse', slug, 'l’article sera à /blog/…'),
      h('div', { class: 'full' }, group('Contenu', editor.el)))),
    h('div', { class: 'card' }, h('div', { class: 'card-body grid' },
      h('div', { class: 'full' }, cover.el),
      field('Résumé', excerpt, 'affiché dans la liste du blogue ; par défaut le début du texte'),
      field('Description pour Google', seo, '160 caractères idéalement'))),
    h('div', { class: 'card' }, h('div', { class: 'card-body grid grid-3' },
      field('Statut', status), field('Date de publication', date, 'une date future programme l’article'),
      field('Catégorie', category), categoryList)),
    h('div', { class: 'sticky-actions' },
      isNew ? h('span') : h('div', { class: 'row' },
        deleteButton('Supprimer', `Supprimer l’article « ${p.title} » ? Cette action est définitive.`, `/api/admin/posts/${p.id}`, '#/blogue'),
        p.status === 'published' && state.siteUrl ? h('a', { class: 'btn', href: `${state.siteUrl}/blog/${p.slug}`, target: '_blank', rel: 'noopener' }, 'Voir') : null),
      save));
  return [head(isNew ? 'Nouvel article' : p.title, h('a', { href: '#/blogue' }, 'Blogue')), form];
}

// ---------- médiathèque ----------

async function mediaView() {
  const { data } = await api('GET', '/api/admin/media');
  const fileInput = h('input', { type: 'file', accept: IMAGE_TYPES, multiple: true, hidden: true });
  const drop = h('div', { class: 'drop' }, 'Déposez des images ici ou ', h('button', { type: 'button', onclick: () => fileInput.click() }, 'choisissez des fichiers'), fileInput,
    h('div', { class: 'muted', style: 'margin-top:6px;font-size:13px' }, 'JPEG, PNG, WebP, AVIF ou GIF, 10 Mo maximum chacune'));
  const uploadAll = async (files) => {
    let ok = 0;
    for (const f of files) {
      try { await uploadFile(f); ok++; } catch (err) { toast(`${f.name} : ${err.message}`, 'error'); }
    }
    if (ok) toast(`${ok} image${ok > 1 ? 's' : ''} téléversée${ok > 1 ? 's' : ''}`);
    render();
  };
  fileInput.addEventListener('change', () => uploadAll([...fileInput.files]));
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); uploadAll([...e.dataTransfer.files]); });

  const tiles = data.map((m) => {
    const alt = h('input', { value: m.alt, placeholder: 'Texte alternatif', maxlength: 300, 'aria-label': `Texte alternatif de ${m.filename}` });
    alt.addEventListener('change', async () => {
      try { await api('PUT', `/api/admin/media/${m.key}`, { alt: alt.value }); toast('Texte alternatif enregistré'); }
      catch (err) { toast(err.message, 'error'); }
    });
    return h('div', { class: 'tile' },
      h('a', { href: m.url, target: '_blank', rel: 'noopener' }, h('img', { src: m.url, alt: m.alt || m.filename, loading: 'lazy' })),
      h('div', { class: 'meta' },
        h('span', { class: 'name', title: m.filename }, m.filename),
        h('span', null, `${Math.max(1, Math.round(m.size / 1024))} Ko · ${formatDate(m.created_at)}`),
        alt,
        h('div', { class: 'row' },
          h('button', { class: 'icon', onclick: async () => { await navigator.clipboard?.writeText(m.url).catch(() => {}); toast('Adresse copiée'); } }, 'Copier l’adresse'),
          h('button', { class: 'icon danger', onclick: async (e) => {
            if (!confirm(`Supprimer ${m.filename} ? Les pages qui l’utilisent afficheront une image manquante.`)) return;
            await busy(e.currentTarget, async () => {
              try { await api('DELETE', `/api/admin/media/${m.key}`); toast('Image supprimée'); render(); }
              catch (err) { toast(err.message, 'error'); }
            });
          } }, 'Supprimer'))));
  });
  return [head('Médias'), drop, data.length ? h('div', { class: 'media-grid' }, tiles) : h('div', { class: 'empty' }, 'Aucune image pour l’instant.')];
}

// ---------- réglages ----------

const TEXT_SETTINGS = [
  ['Identité', [
    ['site_name', 'Nom du commerce'],
    ['tagline', 'Slogan'],
    ['site_url', 'Adresse du site public', 'sert aux aperçus d’images et aux liens « Voir »'],
  ]],
  ['Coordonnées', [
    ['phone', 'Téléphone'],
    ['email', 'Courriel'],
    ['address', 'Adresse'],
    ['map_url', 'Lien Google Maps'],
  ]],
  ['Réseaux et avis', [
    ['facebook_url', 'Page Facebook'],
    ['instagram_url', 'Instagram'],
    ['review_url', 'Lien pour laisser un avis Google'],
  ]],
  ['Accueil', [
    ['announcement', 'Bandeau d’annonce', 'laisser vide pour le masquer'],
    ['hero_title', 'Grand titre'],
    ['hero_subtitle', 'Sous-titre'],
  ]],
];
// Keys edited on the Confidentialité screen; kept out of the « Autres réglages » JSON here.
const PRIVACY_KEYS = [
  'consent_enabled', 'consent_version', 'consent_title', 'consent_message', 'consent_accept_label', 'consent_reject_label',
  'consent_customize_label', 'consent_save_label', 'consent_analytics_label', 'consent_analytics_text', 'consent_marketing_label',
  'consent_marketing_text', 'privacy_page', 'terms_page', 'ga4_id', 'google_ads_id', 'gtm_id', 'meta_pixel_id',
  'google_site_verification', 'bing_site_verification', 'facebook_domain_verification', 'seo_description', 'seo_image', 'seo_noindex',
];
const HANDLED = new Set(['hero_image', 'home_intro', 'hours', 'footer_about', ...PRIVACY_KEYS, ...TEXT_SETTINGS.flatMap(([, f]) => f.map(([k]) => k))]);

async function settingsView() {
  const values = await api('GET', '/api/admin/settings');
  const inputs = {};
  const groups = TEXT_SETTINGS.map(([title, fields]) =>
    h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', null, title)),
      h('div', { class: 'card-body grid' }, fields.map(([key, label, hint]) => {
        inputs[key] = h('input', { name: key, value: values[key] ?? '' });
        return field(label, inputs[key], hint);
      }))));

  const hero = imageField('hero_image', 'Image d’accueil', values.hero_image || '');
  const intro = richEditor('home_intro', values.home_intro || '');
  const footer = h('textarea', { name: 'footer_about', rows: 3 });
  footer.value = values.footer_about || '';

  // Heures d’ouverture : lignes « jours / heures » modifiables.
  let hours = Array.isArray(values.hours) ? values.hours.map((r) => ({ ...r })) : [];
  const hoursList = h('div', { class: 'hours' });
  const drawHours = () => hoursList.replaceChildren(
    ...hours.map((row, i) => {
      const days = h('input', { value: row.days, placeholder: 'Mardi', 'aria-label': 'Jours' });
      const time = h('input', { value: row.hours, placeholder: '9 h 30 à 17 h', 'aria-label': 'Heures' });
      days.addEventListener('input', () => { row.days = days.value; });
      time.addEventListener('input', () => { row.hours = time.value; });
      return h('div', { class: 'hours-row' }, days, time,
        h('button', { type: 'button', class: 'icon danger', 'aria-label': 'Retirer la ligne', onclick: () => { hours.splice(i, 1); drawHours(); } }, '✕'));
    }),
    h('button', { type: 'button', onclick: () => { hours.push({ days: '', hours: '' }); drawHours(); } }, 'Ajouter une ligne'));
  drawHours();

  const extraKeys = Object.keys(values).filter((k) => !HANDLED.has(k));
  const extras = h('textarea', { name: 'extra', class: 'tall', style: 'min-height:120px' });
  extras.value = JSON.stringify(Object.fromEntries(extraKeys.map((k) => [k, values[k]])), null, 2);

  const save = h('button', { class: 'primary', type: 'submit' }, 'Enregistrer les réglages');
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    busy(save, async () => {
      try {
        let extra;
        try { extra = JSON.parse(extras.value || '{}'); } catch { throw new ApiError('extra : les autres réglages doivent être du JSON valide', { details: { field: 'extra' } }); }
        if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) throw new ApiError('extra : un objet JSON est attendu', { details: { field: 'extra' } });
        const body = { ...extra, hero_image: hero.value, home_intro: intro.value, footer_about: footer.value.trim(),
          hours: hours.filter((r) => r.days.trim() || r.hours.trim()).map((r) => ({ days: r.days.trim(), hours: r.hours.trim() })) };
        for (const key of Object.keys(inputs)) body[key] = inputs[key].value.trim();
        const saved = await api('PUT', '/api/admin/settings', body);
        state.siteUrl = (saved.site_url || '').replace(/\/+$/, '');
        toast('Réglages enregistrés');
      } catch (err) { showFormError(form, err); }
    });
  } },
    groups[0], groups[1],
    h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', null, 'Heures d’ouverture')), h('div', { class: 'card-body' }, hoursList)),
    groups[2], groups[3],
    h('div', { class: 'card' }, h('div', { class: 'card-body grid' },
      h('div', { class: 'full' }, hero.el),
      h('div', { class: 'full' }, group('Texte de présentation (accueil)', intro.el)),
      h('div', { class: 'full' }, field('Texte du pied de page', footer)))),
    h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', null, 'Autres réglages')),
      h('div', { class: 'card-body' }, field('JSON', extras, 'valeurs supplémentaires lues par le site'))),
    h('div', { class: 'sticky-actions' }, h('span'), save));
  return [head('Réglages'), form];
}

// ---------- confidentialité, témoins et suivi ----------

const TRACKERS = [
  ['ga4_id', 'Google Analytics 4', 'G-XXXXXXXXXX', 'mesure d’audience', 'Admin Google Analytics › Flux de données › ID de mesure'],
  ['google_ads_id', 'Google Ads', 'AW-123456789', 'marketing', 'Google Ads › Outils › Conversions › ID de conversion'],
  ['gtm_id', 'Google Tag Manager', 'GTM-XXXXXXX', 'les deux catégories', 'Conteneur Tag Manager ; ses balises reçoivent l’état du consentement'],
  ['meta_pixel_id', 'Pixel Meta (Facebook)', '123456789012345', 'marketing', 'Gestionnaire d’événements Meta › Sources de données'],
];

async function privacyView() {
  const [values, pagesRes] = await Promise.all([api('GET', '/api/admin/settings'), api('GET', '/api/admin/pages')]);
  const pages = pagesRes.data;
  const inputs = {};
  const val = (k) => (values[k] === null || values[k] === undefined ? '' : String(values[k]));
  const input = (key, attrs = {}) => (inputs[key] = h('input', { name: key, value: val(key), autocomplete: 'off', ...attrs }));
  const area = (key, rows, maxlength) => {
    const t = h('textarea', { name: key, rows, maxlength });
    t.value = val(key);
    return (inputs[key] = t);
  };
  const check = (key, label) => {
    inputs[key] = h('input', { type: 'checkbox', name: key, checked: values[key] === true });
    return h('label', { class: 'check' }, inputs[key], label);
  };

  // Pages légales : choix parmi les pages du CMS, avec leur statut.
  const pagePicker = (key, label, hint) => {
    const select = h('select', { name: key },
      h('option', { value: '' }, '— Aucune —'),
      pages.map((p) => h('option', { value: p.slug }, `${p.title} (${STATUS_LABEL[p.status]})`)));
    select.value = val(key);
    inputs[key] = select;
    const note = h('div', { class: 'note-line' });
    const draw = () => {
      const p = pages.find((x) => x.slug === select.value);
      note.replaceChildren(...(p
        ? [h('span', { class: `badge ${p.status}` }, p.status === 'draft' ? 'brouillon : pas encore affichée sur le site' : 'publiée'),
            h('a', { href: `#/pages/${p.id}` }, 'Modifier la page')]
        : [h('span', { class: 'muted' }, 'Aucun lien affiché sur le site')]));
    };
    select.addEventListener('change', draw);
    draw();
    return h('div', { class: 'field-group' }, h('span', { class: 'field-label' }, label, h('span', { class: 'hint' }, ` · ${hint}`)), select, note);
  };

  // Bannière : aperçu en direct.
  const preview = h('div', { class: 'consent-preview', 'aria-hidden': 'true' });
  const drawPreview = () => {
    const v = (k, d) => (inputs[k]?.value || '').trim() || d;
    preview.replaceChildren(
      h('strong', null, v('consent_title', 'Votre vie privée')),
      h('p', null, v('consent_message', '…')),
      h('div', { class: 'row' },
        h('span', { class: 'fake-btn' }, v('consent_customize_label', 'Personnaliser')),
        h('span', { class: 'fake-btn' }, v('consent_reject_label', 'Tout refuser')),
        h('span', { class: 'fake-btn primary' }, v('consent_accept_label', 'Tout accepter'))));
  };

  const version = Number(values.consent_version) || 1;
  const bump = h('input', { type: 'checkbox', name: 'consent_bump' });
  const status = h('div', { class: 'status-line', role: 'status' });
  const drawStatus = () => {
    const active = TRACKERS.filter(([k]) => inputs[k].value.trim()).map(([, name]) => name);
    const enabled = inputs.consent_enabled.checked;
    status.className = `status-line ${active.length && !enabled ? 'warn' : ''}`;
    status.textContent = !active.length
      ? 'Aucun outil configuré : aucun témoin de mesure, et la bannière ne s’affiche pas.'
      : enabled
        ? `Bannière affichée aux visiteurs. Après leur accord : ${active.join(', ')}.`
        : `Bannière désactivée : ${active.join(', ')} ne seront pas chargés, faute de consentement.`;
  };

  const seoImage = imageField('seo_image', 'Image de partage par défaut', val('seo_image'), 'aperçu Facebook, Messenger… quand la page n’a pas d’image');

  const cards = [
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', null, 'Bannière de consentement aux témoins'), h('span', { class: 'muted' }, `version ${version}`)),
      h('div', { class: 'card-body grid' },
        h('div', { class: 'full' }, check('consent_enabled', 'Demander le consentement des visiteurs avant de charger les outils de mesure et de publicité')),
        h('div', { class: 'full' }, status),
        field('Titre', input('consent_title', { maxlength: 120 })),
        field('Bouton « accepter »', input('consent_accept_label', { maxlength: 40 })),
        h('div', { class: 'full' }, field('Message', area('consent_message', 3, 1000))),
        field('Bouton « refuser »', input('consent_reject_label', { maxlength: 40 })),
        field('Bouton « personnaliser »', input('consent_customize_label', { maxlength: 40 })),
        field('Bouton « enregistrer mes choix »', input('consent_save_label', { maxlength: 40 })),
        h('div', { class: 'field-group' }, h('span', { class: 'field-label' }, 'Aperçu'), preview),
        field('Catégorie « mesure d’audience »', input('consent_analytics_label', { maxlength: 80 })),
        field('Description', input('consent_analytics_text', { maxlength: 400 })),
        field('Catégorie « marketing »', input('consent_marketing_label', { maxlength: 80 })),
        field('Description', input('consent_marketing_text', { maxlength: 400 })),
        h('div', { class: 'full' }, h('label', { class: 'check' }, bump,
          'Redemander le consentement à tous les visiteurs (à cocher après un changement important, p. ex. un nouvel outil)')))),

    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', null, 'Pages légales')),
      h('div', { class: 'card-body grid' },
        pagePicker('privacy_page', 'Politique de confidentialité', 'liée dans la bannière et le pied de page'),
        pagePicker('terms_page', 'Conditions d’utilisation', 'liée dans le pied de page'),
        h('p', { class: 'full muted' }, 'Les modèles fournis contiennent des passages « À compléter ». Relisez-les, complétez-les, puis publiez-les depuis Pages.'))),

    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', null, 'Mesure d’audience et publicité')),
      h('div', { class: 'card-body grid' },
        TRACKERS.map(([key, label, example, category, where]) =>
          field(label, input(key, { placeholder: example, spellcheck: 'false' }), `${category} · ${where}`)),
        h('p', { class: 'full muted' }, 'Laissez vide pour désactiver. Ces outils ne se chargent qu’après l’accord du visiteur (mode Consentement de Google v2).'))),

    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', null, 'Vérification de propriété du site')),
      h('div', { class: 'card-body grid grid-3' },
        field('Google Search Console', input('google_site_verification', { spellcheck: 'false' }), 'valeur « content » de la balise'),
        field('Bing Webmaster Tools', input('bing_site_verification', { spellcheck: 'false' }), 'valeur « content »'),
        field('Meta (domaine)', input('facebook_domain_verification', { spellcheck: 'false' }), 'valeur « content »'))),

    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', null, 'Moteurs de recherche et partage')),
      h('div', { class: 'card-body grid' },
        h('div', { class: 'full' }, field('Description par défaut', area('seo_description', 2, 300), 'utilisée quand une page n’a pas sa propre description ; 160 caractères idéalement')),
        h('div', { class: 'full' }, seoImage.el),
        h('div', { class: 'full' }, check('seo_noindex', 'Demander aux moteurs de recherche de ne pas indexer le site (p. ex. tant qu’il est en préparation)')))),
  ];

  for (const k of Object.keys(inputs)) inputs[k].addEventListener('input', () => { drawPreview(); drawStatus(); });
  inputs.consent_enabled.addEventListener('change', drawStatus);
  drawPreview();
  drawStatus();

  const save = h('button', { class: 'primary', type: 'submit' }, 'Enregistrer');
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    busy(save, async () => {
      try {
        const body = {};
        for (const [key, el] of Object.entries(inputs)) body[key] = el.type === 'checkbox' ? el.checked : el.value.trim();
        body.seo_image = seoImage.value;
        body.consent_version = version + (bump.checked ? 1 : 0);
        await api('PUT', '/api/admin/settings', body);
        toast(bump.checked ? 'Enregistré ; le consentement sera redemandé' : 'Enregistré');
        render();
      } catch (err) { showFormError(form, err); }
    });
  } }, cards, h('div', { class: 'sticky-actions' }, h('span'), save));
  return [head('Confidentialité et suivi'), form];
}

// ---------- infolettre ----------

const NL_STATUS = { subscribed: 'abonnée', pending: 'en attente', unsubscribed: 'désabonnée', bounced: 'rejetée' };
const NL_BADGE = { subscribed: 'published', pending: 'draft', unsubscribed: '', bounced: '' };
const CAMPAIGN_STATUS = { draft: 'brouillon', sending: 'envoi en cours', sent: 'envoyée' };
const CAMPAIGN_BADGE = { draft: 'draft', sending: 'star', sent: 'published' };
const nlState = { q: '', status: '', offset: 0 };
const NL_PAGE = 50;

function nlTabs(active) {
  return h('div', { class: 'row', style: 'margin-bottom:16px' },
    h('a', { class: `btn ${active === 'abonnees' ? 'primary' : ''}`, href: '#/infolettre' }, 'Abonnées'),
    h('a', { class: `btn ${active === 'campagnes' ? 'primary' : ''}`, href: '#/infolettre/campagnes' }, 'Campagnes'));
}

function smtpNotice(st) {
  if (st.smtp_configured) return null;
  return h('div', { class: 'alert' },
    'L’envoi de courriels n’est pas configuré : les inscriptions sont fermées et aucune campagne ne peut partir. ',
    'Ajoutez les secrets SMTP_HOST, SMTP_USER et SMTP_PASS (et SMTP_PORT au besoin) au Worker lingerie-cms ',
    '(Cloudflare › Workers › lingerie-cms › Paramètres › Variables et secrets, type « Secret »).');
}

function subscriberDialog(sub, after) {
  const email = h('input', { type: 'email', name: 'email', value: sub?.email || '', required: true, maxlength: 254 });
  const name = h('input', { name: 'name', value: sub?.name || '', maxlength: 200 });
  const status = h('select', { name: 'status' }, Object.entries(NL_STATUS).map(([v, l]) => h('option', { value: v }, l)));
  status.value = sub?.status || 'subscribed';
  const save = h('button', { class: 'primary', type: 'submit' }, sub ? 'Enregistrer' : 'Ajouter');
  const dialog = h('dialog', null);
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    busy(save, async () => {
      try {
        const body = { email: email.value, name: name.value, status: status.value };
        if (sub) await api('PUT', `/api/admin/newsletter/subscribers/${sub.id}`, body);
        else await api('POST', '/api/admin/newsletter/subscribers', body);
        toast(sub ? 'Abonnée modifiée' : 'Abonnée ajoutée');
        dialog.close();
        after();
      } catch (err) { showFormError(form, err); }
    });
  } },
    h('div', { class: 'card-head' }, h('h2', null, sub ? 'Modifier l’abonnée' : 'Ajouter une abonnée')),
    h('div', { class: 'card-body grid' },
      h('div', { class: 'full' }, field('Courriel', email)), field('Nom', name), field('Statut', status),
      h('p', { class: 'muted full', style: 'margin:0;font-size:13px' }, 'N’ajoutez que des personnes qui ont accepté de recevoir l’infolettre (Loi canadienne anti-pourriel).')),
    h('div', { class: 'card-head', style: 'border-top:1px solid var(--border);border-bottom:0' },
      h('button', { type: 'button', onclick: () => dialog.close() }, 'Annuler'), save));
  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function importDialog(after) {
  const text = h('textarea', { name: 'csv', class: 'tall', placeholder: 'marie@exemple.ca, Marie Tremblay\njulie@exemple.ca' });
  const file = h('input', { type: 'file', accept: '.csv,text/csv,text/plain' });
  file.addEventListener('change', async () => { if (file.files[0]) text.value = await file.files[0].text(); });
  const save = h('button', { class: 'primary', type: 'submit' }, 'Importer');
  const dialog = h('dialog', null);
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    busy(save, async () => {
      try {
        const r = await api('POST', '/api/admin/newsletter/import', { csv: text.value });
        toast(`${r.imported} importée(s), ${r.duplicates} déjà présente(s), ${r.invalid} ligne(s) invalide(s)`);
        dialog.close();
        after();
      } catch (err) { showFormError(form, err); }
    });
  } },
    h('div', { class: 'card-head' }, h('h2', null, 'Importer des abonnées')),
    h('div', { class: 'card-body', style: 'display:flex;flex-direction:column;gap:12px' },
      h('p', { class: 'muted', style: 'margin:0' }, 'Une personne par ligne : courriel, puis le nom (facultatif). Les adresses déjà présentes sont ignorées. Importez seulement des personnes qui ont consenti.'),
      text, file),
    h('div', { class: 'card-head', style: 'border-top:1px solid var(--border);border-bottom:0' },
      h('button', { type: 'button', onclick: () => dialog.close() }, 'Annuler'), save));
  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

async function exportCsv() {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await api('GET', `/api/admin/newsletter/subscribers?limit=1000&offset=${offset}`);
    rows.push(...page.data);
    if (rows.length >= page.total || !page.data.length) break;
  }
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = ['courriel,nom,statut,source,consentement,inscription', ...rows.map((r) =>
    [r.email, r.name, NL_STATUS[r.status], r.source, r.consent_at, r.created_at].map(cell).join(','))].join('\r\n');
  const a = h('a', { href: URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv' })), download: 'abonnees-infolettre.csv' });
  a.click();
  URL.revokeObjectURL(a.href);
}

async function newsletterView() {
  const params = new URLSearchParams({ limit: NL_PAGE, offset: nlState.offset });
  if (nlState.q) params.set('q', nlState.q);
  if (nlState.status) params.set('status', nlState.status);
  const [st, list] = await Promise.all([api('GET', '/api/admin/newsletter/status'), api('GET', `/api/admin/newsletter/subscribers?${params}`)]);

  const stats = h('div', { class: 'grid', style: 'grid-template-columns:repeat(4,minmax(0,1fr));margin-bottom:16px' },
    Object.entries(NL_STATUS).map(([k, label]) => h('div', { class: 'card', style: 'margin:0' }, h('div', { class: 'card-body' },
      h('div', { style: 'font-size:26px;font-weight:700;font-variant-numeric:tabular-nums' }, st.counts[k].toLocaleString('fr-CA')),
      h('div', { class: 'muted', style: 'font-size:12px;text-transform:uppercase;letter-spacing:.04em' }, label + (st.counts[k] > 1 ? 's' : ''))))));

  const search = h('input', { type: 'search', value: nlState.q, placeholder: 'Rechercher un courriel ou un nom', 'aria-label': 'Rechercher', style: 'flex:1;min-width:200px' });
  let timer;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { nlState.q = search.value.trim(); nlState.offset = 0; render(); }, 300); });
  const filter = h('select', { 'aria-label': 'Statut', style: 'width:auto', onchange: () => { nlState.status = filter.value; nlState.offset = 0; render(); } },
    h('option', { value: '' }, 'Tous les statuts'), Object.entries(NL_STATUS).map(([v, l]) => h('option', { value: v }, l)));
  filter.value = nlState.status;

  const rows = list.data.map((s) => h('tr', { tabindex: 0, onclick: () => subscriberDialog(s, render), onkeydown: (e) => e.key === 'Enter' && subscriberDialog(s, render) },
    h('td', null, h('strong', null, s.email), s.name ? h('div', { class: 'muted' }, s.name) : null),
    h('td', { class: 'hide-sm muted' }, { site: 'site', admin: 'ajout manuel', import: 'import' }[s.source] || s.source),
    h('td', { class: 'hide-sm' }, formatDate(s.created_at)),
    h('td', { class: 'num' }, h('span', { class: `badge ${NL_BADGE[s.status]}` }, NL_STATUS[s.status])),
    h('td', { class: 'num' }, h('button', { class: 'icon danger', onclick: async (e) => {
      e.stopPropagation();
      if (!confirm(`Supprimer définitivement ${s.email} ?\nPour respecter un désabonnement, mettez plutôt le statut « désabonnée » : l’adresse ne sera pas réimportée par erreur.`)) return;
      await busy(e.currentTarget, async () => {
        try { await api('DELETE', `/api/admin/newsletter/subscribers/${s.id}`); toast('Supprimée'); render(); }
        catch (err) { toast(err.message, 'error'); }
      });
    } }, 'Supprimer'))));

  const end = Math.min(nlState.offset + NL_PAGE, list.total);
  const pager = list.total > NL_PAGE ? h('div', { class: 'card-head', style: 'border-top:1px solid var(--border);border-bottom:0' },
    h('span', { class: 'muted' }, `${nlState.offset + 1}–${end} sur ${list.total}`),
    h('div', { class: 'row' },
      h('button', { disabled: nlState.offset === 0, onclick: () => { nlState.offset = Math.max(0, nlState.offset - NL_PAGE); render(); } }, '‹ Précédentes'),
      h('button', { disabled: end >= list.total, onclick: () => { nlState.offset += NL_PAGE; render(); } }, 'Suivantes ›'))) : null;

  return [
    head('Infolettre', null,
      h('button', { onclick: () => importDialog(render) }, 'Importer'),
      h('button', { onclick: (e) => busy(e.currentTarget, () => exportCsv().catch((err) => toast(err.message, 'error'))) }, 'Exporter (CSV)'),
      h('button', { class: 'primary', onclick: () => subscriberDialog(null, render) }, 'Ajouter une abonnée')),
    nlTabs('abonnees'), smtpNotice(st), stats,
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('div', { class: 'row', style: 'flex:1' }, search, filter)),
      list.data.length
        ? h('table', null,
            h('thead', null, h('tr', null, h('th', null, 'Courriel'), h('th', { class: 'hide-sm' }, 'Source'), h('th', { class: 'hide-sm' }, 'Inscription'), h('th', { class: 'num' }, 'Statut'), h('th', null, ''))),
            h('tbody', null, rows))
        : h('div', { class: 'empty' }, nlState.q || nlState.status ? 'Aucun résultat.' : 'Aucune abonnée pour l’instant. Le formulaire du pied de page du site recueille les inscriptions.'),
      pager),
  ];
}

async function campaignsView() {
  const [st, { data }] = await Promise.all([api('GET', '/api/admin/newsletter/status'), api('GET', '/api/admin/newsletter/campaigns')]);
  const body = data.length
    ? h('table', null,
        h('thead', null, h('tr', null, h('th', null, 'Sujet'), h('th', { class: 'hide-sm' }, 'Créée'), h('th', { class: 'num' }, 'Envoyés'), h('th', { class: 'num' }, 'Statut'))),
        h('tbody', null, data.map((c) => h('tr', { tabindex: 0, onclick: () => go(`#/infolettre/${c.id}`), onkeydown: (e) => e.key === 'Enter' && go(`#/infolettre/${c.id}`) },
          h('td', null, h('strong', null, c.subject)),
          h('td', { class: 'hide-sm' }, formatDate(c.created_at)),
          h('td', { class: 'num' }, c.total ? `${c.sent} / ${c.total}${c.failed ? ` · ${c.failed} échec${c.failed > 1 ? 's' : ''}` : ''}` : '—'),
          h('td', { class: 'num' }, h('span', { class: `badge ${CAMPAIGN_BADGE[c.status]}` }, CAMPAIGN_STATUS[c.status]))))))
    : h('div', { class: 'empty' }, 'Aucune campagne pour l’instant.');
  return [
    head('Infolettre', null, h('a', { class: 'btn primary', href: '#/infolettre/nouvelle' }, 'Nouvelle campagne')),
    nlTabs('campagnes'), smtpNotice(st), h('div', { class: 'card' }, body),
  ];
}

async function campaignEditView(id) {
  const isNew = id === 'nouvelle';
  const [st, c] = await Promise.all([
    api('GET', '/api/admin/newsletter/status'),
    isNew ? { subject: '', body: '<p>Bonjour,</p><p>Votre message ici…</p>', status: 'draft' } : api('GET', `/api/admin/newsletter/campaigns/${id}`),
  ]);
  const locked = c.status !== 'draft';
  const subject = h('input', { name: 'subject', value: c.subject, required: true, maxlength: 300, disabled: locked });
  const editor = richEditor('body', c.body);
  if (locked) editor.el.querySelectorAll('[contenteditable], button, select, textarea').forEach((el) => { el.setAttribute('contenteditable', 'false'); el.disabled = true; });

  let campaignId = isNew ? null : c.id;
  const saveDraft = async () => {
    const payload = { subject: subject.value, body: editor.value };
    const saved = campaignId ? await api('PUT', `/api/admin/newsletter/campaigns/${campaignId}`, payload) : await api('POST', '/api/admin/newsletter/campaigns', payload);
    campaignId = saved.id;
    return saved;
  };

  const testTo = h('input', { type: 'email', placeholder: 'votre courriel', 'aria-label': 'Courriel de test', style: 'width:220px' });
  const testBtn = h('button', { type: 'button', onclick: (e) => busy(e.currentTarget, async () => {
    try {
      if (!locked) await saveDraft();
      await api('POST', `/api/admin/newsletter/campaigns/${campaignId}/test`, { to: testTo.value });
      toast(`Courriel de test envoyé à ${testTo.value}`);
    } catch (err) { toast(err.message, 'error'); }
  }) }, 'Envoyer un test');

  const bar = h('div', { style: 'height:8px;border-radius:99px;background:var(--surface-2);overflow:hidden;margin-top:12px' }, h('div', { style: 'height:100%;width:0;background:var(--accent);transition:width .3s' }));
  const progress = h('p', { class: 'muted', style: 'margin:8px 0 0' });
  const sendBtn = h('button', { type: 'button', class: 'primary', disabled: !st.smtp_configured || c.status === 'sent', onclick: (e) => busy(e.currentTarget, async () => {
    try {
      if (c.status === 'draft') {
        await saveDraft();
        const n = st.counts.subscribed;
        if (!confirm(`Envoyer « ${subject.value} » à ${n} abonnée${n > 1 ? 's' : ''} ? L’envoi ne peut pas être annulé.`)) return;
        await api('POST', `/api/admin/newsletter/campaigns/${campaignId}/send`);
        c.status = 'sending';
      }
      let sent = 0, failed = 0, remaining = 1, total = null;
      while (remaining > 0) {
        const r = await api('POST', `/api/admin/newsletter/campaigns/${campaignId}/batch`);
        sent += r.sent; failed += r.failed; remaining = r.remaining;
        total ??= sent + failed + remaining;
        bar.firstChild.style.width = `${total ? Math.round(((total - remaining) / total) * 100) : 100}%`;
        progress.textContent = `${sent} envoyé${sent > 1 ? 's' : ''}, ${failed} échec${failed > 1 ? 's' : ''}, ${remaining} restant${remaining > 1 ? 's' : ''}`;
        if (remaining && !r.sent && !r.failed) throw new Error('L’envoi n’avance plus. Vérifiez les réglages SMTP, puis reprenez.');
      }
      toast('Campagne envoyée');
      go('#/infolettre/campagnes');
    } catch (err) { toast(`${err.message} Vous pouvez reprendre l’envoi.`, 'error'); }
  }) }, c.status === 'sending' ? 'Reprendre l’envoi' : `Envoyer à ${st.counts.subscribed} abonnée${st.counts.subscribed > 1 ? 's' : ''}`);

  const save = h('button', { type: 'submit', disabled: locked }, isNew ? 'Créer le brouillon' : 'Enregistrer le brouillon');
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    busy(save, async () => {
      try { const saved = await saveDraft(); toast('Brouillon enregistré'); if (isNew) go(`#/infolettre/${saved.id}`); }
      catch (err) { showFormError(form, err); }
    });
  } },
    smtpNotice(st),
    h('div', { class: 'card' }, h('div', { class: 'card-body grid' },
      h('div', { class: 'full' }, field('Sujet', subject)),
      h('div', { class: 'full' }, group('Contenu', editor.el, 'le nom du commerce, l’adresse et le lien de désabonnement sont ajoutés automatiquement')))),
    h('div', { class: 'card' }, h('div', { class: 'card-body' },
      h('div', { class: 'row' }, testTo, testBtn),
      c.status !== 'sent' ? h('div', { style: 'margin-top:16px' }, sendBtn, bar, progress) : h('p', { class: 'muted', style: 'margin:12px 0 0' }, `Envoyée le ${formatDate(c.sent_at)}.`))),
    h('div', { class: 'sticky-actions' },
      isNew || c.status === 'sending' ? h('span') : deleteButton('Supprimer', `Supprimer la campagne « ${c.subject} » ?`, `/api/admin/newsletter/campaigns/${c.id}`, '#/infolettre/campagnes'),
      save));
  return [head(isNew ? 'Nouvelle campagne' : c.subject, h('a', { href: '#/infolettre/campagnes' }, 'Infolettre › Campagnes')), form];
}

// ---------- routeur ----------

async function loadSiteUrl() {
  if (state.siteUrl) return;
  try {
    const s = await api('GET', '/api/admin/settings');
    state.siteUrl = (s.site_url || '').replace(/\/+$/, '');
  } catch {
    /* sans site_url, les chemins /uploads/… ne s’affichent simplement pas en aperçu */
  }
}

async function render() {
  if (!state.token) {
    app.replaceChildren(loginView());
    return;
  }
  const [section = 'pages', id] = location.hash.replace(/^#\/?/, '').split('/');
  const views = {
    pages: () => (id ? pageEditView(id) : pagesView()),
    blogue: () => (id ? postEditView(id) : postsView()),
    medias: mediaView,
    reglages: settingsView,
    confidentialite: privacyView,
    infolettre: () => (id === 'campagnes' ? campaignsView() : id ? campaignEditView(id) : newsletterView()),
  };
  const view = views[section] || pagesView;
  app.replaceChildren(shell(h('p', { class: 'muted' }, 'Chargement…')));
  try {
    await loadSiteUrl();
    const content = await view();
    if (!state.token) return;
    app.replaceChildren(shell(content));
    window.scrollTo(0, 0);
  } catch (err) {
    if (!state.token) return;
    app.replaceChildren(shell([head('Un problème est survenu'), h('div', { class: 'alert' }, err.message), h('button', { onclick: render }, 'Réessayer')]));
  }
}

window.addEventListener('hashchange', render);
render();
