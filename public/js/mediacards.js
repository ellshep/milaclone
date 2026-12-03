'use strict';

import { colorVar, lucideEl, normalizeUrl, httpHref, embedUrl, fileIcon } from './util.js';
import { saveData } from './editing.js';
import { openLightbox } from './lightbox.js';

// Link, image and file cards: what a URL or an upload puts on the board.
// `makeField` and `richField` are cards.js's field builders.

export function buildLink(el, it, makeField, richField) {
  el.classList.add('link');
  const embed = embedUrl(it.data.url);
  // ponytail: render() rebuilds every card, so a playing embed restarts when the
  // board re-renders; keyed rendering (reuse unchanged card elements) would fix it.
  if (embed) {
    el.classList.add('embed');
    const frame = document.createElement('iframe');
    frame.className = 'embed-frame' + (embed.includes('spotify') ? ' audio' : '');
    frame.src = embed;
    frame.title = it.data.title || 'Embedded player';
    frame.loading = 'lazy';
    frame.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    el.appendChild(frame);
  }
  const bar = document.createElement('div');
  bar.className = 'lbar';
  bar.style.background = colorVar(it.color || 'blue');
  const body = document.createElement('div');
  body.className = 'lbody';
  el.append(bar, body);
  const title = makeField('input', 'ltitle', it.data.title, 'Link title');
  const url = makeField('input', 'lurl', it.data.url, 'https://…');
  title.addEventListener('input', () => saveData(it, { title: title.value }));
  url.addEventListener('input', () => {
    saveData(it, { url: url.value });
    open.href = normalizeUrl(url.value);
  });
  const open = document.createElement('a');
  open.className = 'open';
  open.target = '_blank';
  open.rel = 'noopener';
  open.textContent = 'Open ↗';
  open.href = normalizeUrl(it.data.url || '#');
  open.setAttribute('data-nodrag', '');
  const row = Object.assign(document.createElement('div'), { className: 'lrow' });
  row.append(url, open);
  body.append(title, row, richField('lnote', it, 'Add a note…'));
}

export function buildImage(el, it, makeField) {
  el.classList.add('image');
  if (it.data.transparent) el.classList.add('transparent');
  const img = document.createElement('img');
  img.src = it.data.src;
  img.alt = it.data.caption || it.data.name || '';
  if (it.data.naturalW && it.data.naturalH) img.style.aspectRatio = it.data.naturalW + ' / ' + it.data.naturalH;
  el.appendChild(img);
  const caption = makeField('input', 'icaption', it.data.caption, 'Add a caption');
  caption.setAttribute('aria-label', 'Caption');
  caption.addEventListener('input', () => saveData(it, { caption: caption.value }));
  el.appendChild(caption);
  el.addEventListener('dblclick', e => {
    if (el.classList.contains('editing') && e.target.closest('[data-edit]')) return;
    openLightbox(it.id);
  });
}

export function buildFile(el, it) {
  el.classList.add('file');
  const icon = document.createElement('div');
  icon.className = 'ficon';
  icon.appendChild(lucideEl(fileIcon(it.data.name, it.data.mime)));
  const name = document.createElement('div');
  name.className = 'fname';
  name.textContent = it.data.name || 'File';
  name.title = it.data.name || '';
  const open = document.createElement('a');
  open.className = 'fopen';
  open.setAttribute('data-nodrag', '');
  open.href = httpHref(it.data.src);
  open.target = '_blank';
  open.rel = 'noopener';
  open.download = it.data.name || '';
  open.textContent = 'Open ↗';
  el.appendChild(icon);
  el.appendChild(name);
  el.appendChild(open);
  const kind = String(it.data.mime || '').split('/')[0];
  if (it.data.src && (kind === 'audio' || kind === 'video')) {
    const media = document.createElement(kind);
    media.className = 'fmedia';
    media.controls = true;
    media.preload = 'metadata';
    // #t= makes Safari paint the first frame as a thumbnail; preload alone shows black there.
    media.src = kind === 'video' ? it.data.src + '#t=0.1' : it.data.src;
    media.setAttribute('data-nodrag', '');
    el.classList.add('has-media');
    el.appendChild(media);
  }
}
