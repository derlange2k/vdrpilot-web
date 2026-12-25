// Tab "Aufnahmen": all recordings and the details of one.

import * as i18n from '../i18n.js';
import { t } from '../i18n.js';
import * as store from '../store.js';
import { settings, state } from '../store.js';
import { button, chip, confirmDialog, contextMenu, h, header, icon, iconButton, placeholder, render, showMenu, spinner } from '../ui.js';
import { connectionPlaceholder, description, detailHead, noResults } from './now.js';
import { watch } from './player.js';

/** If two are equal, the more recent one comes first. */
const orders = {
  date: { title: 'Datum', symbol: 'calendar', compare: () => 0 },
  name: { title: 'Name', symbol: 'letters', compare: (a, b) => i18n.compareNames(a.title, b.title) },
  unwatched: { title: 'Neu', symbol: 'sparkles', compare: (a, b) => b.isNew - a.isNew },
  length: { title: 'Länge', symbol: 'clock', compare: (a, b) => (b.duration ?? 0) - (a.duration ?? 0) },
};

async function askAndDelete(recording) {
  const confirmed = await confirmDialog(t('Aufnahme löschen?'), t('Die Aufnahme wird auf dem VDR gelöscht.'), t('„%@“ löschen', recording.title));
  return confirmed && store.deleteRecording(recording);
}

/** Loads the list and asks again until the plugin has read all picture sizes. */
function recordingsLoader() {
  let timer, isStopped = false, wasConnected = false;
  const load = async () => {
    clearTimeout(timer);
    if (await store.loadRecordings() && !isStopped) timer = setTimeout(load, 2000);
  };
  return {
    load,
    check() {
      const isConnected = state.connection === 'connected';
      if (isConnected && !wasConnected) load();
      wasConnected = isConnected;
    },
    stop() {
      isStopped = true;
      clearTimeout(timer);
    },
  };
}

let search = '';

export function recordingsScreen() {
  const bar = h('div');
  const list = h('div', { class: 'tiles' });
  const overlay = h('div');
  const loader = recordingsLoader();
  const field = h('input', {
    type: 'search', value: search, placeholder: t('Aufnahmen durchsuchen'), 'aria-label': t('Aufnahmen durchsuchen'),
    oninput: () => { search = field.value.trim(); update(); },
  });

  function chooseOrder(event) {
    showMenu([{ heading: t('Sortieren nach') }, ...Object.entries(orders).map(([name, order]) => ({
      title: t(order.title), symbol: order.symbol, checked: name === settings.recordingOrder, action: () => store.set('recordingOrder', name),
    }))], { anchor: event.currentTarget });
  }

  function update() {
    loader.check();
    render(bar, header({
      title: t('Aufnahmen'), large: true,
      actions: [
        iconButton(t('Sortieren nach'), 'sort', chooseOrder, '', { 'data-key': 'order' }),
        iconButton(t('Aktualisieren'), 'refresh', loader.load, state.isLoadingRecordings ? 'busy' : '', { 'data-key': 'refresh' }),
      ],
    }));
    const { compare } = orders[settings.recordingOrder] ?? orders.date;
    const recordings = state.recordings.filter((r) => !search || i18n.contains(r.name, search))
      .sort((a, b) => compare(a, b) || b.date - a.date);
    render(list, recordings.map(tile));
    let message;
    if (!state.recordings.length) {
      message = connectionPlaceholder()
        ?? (state.isLoadingRecordings ? spinner(t('Lade Aufnahmen …')) : placeholder('film', t('Keine Aufnahmen')));
    } else if (!recordings.length) message = noResults(search);
    render(overlay, message);
  }
  return { element: h('div', { class: 'screen wide' }, bar, h('label', { class: 'search' }, icon('search'), field), list, overlay), update, destroy: loader.stop };
}

function tile(recording) {
  const element = h('a', { class: 'tile', href: `#/recordings/${recording.id}`, 'data-key': `recording ${recording.id}`, draggable: 'false' },
    h('div', { class: `recording-title${recording.folder ? '' : ' no-folder'}` }, h('strong', null, recording.title), recording.folder && h('span', null, recording.folder)),
    h('div', { class: 'recording-facts' },
      recording.isNew && h('span', { class: 'dot', role: 'img', 'aria-label': t('Neu') }),
      h('b', { class: 'with-year' }, i18n.date(recording.date)), h('b', { class: 'without-year' }, i18n.dateWithoutYear(recording.date)),
      h('span', { class: 'space' }),
      recording.hasErrors && h('span', { class: 'warning' }, icon('warning', t('Aufnahme enthält Empfangsfehler'))),
      recording.isCut && h('span', { class: 'tint' }, icon('scissors', t('Geschnitten'))),
      recording.format && h('span', { class: 'badge' }, recording.format.name),
      recording.length && h('span', null, `${recording.length} h`)));
  contextMenu(element, () => [
    { title: t('Aufnahme streamen'), symbol: 'play', action: () => watch({ recording }) },
    { heading: t('Am Fernseher') },
    { title: t('Abspielen'), symbol: 'play', action: () => store.play(recording, false) },
    { title: t('Von vorn abspielen'), symbol: 'previous', action: () => store.play(recording, true) },
    { title: t('Löschen'), symbol: 'trash', destructive: true, action: () => askAndDelete(recording) },
  ]);
  return element;
}

// --- Details ---

export function recordingScreen(number) {
  const element = h('div', { class: 'screen wide recording' });
  const backdrop = h('div', { class: 'backdrop' });
  const loader = recordingsLoader();
  let recording, info, picture, isStopped = false, isLoading = true, isLoadingPicture = true;

  const find = () => state.recordings.find((r) => String(r.id) === number);

  async function loadDetails() {
    store.recordingInfo(recording).then((result) => {
      info = result;
      isLoading = false;
      if (!isStopped) update();
    });
    const data = await store.recordingPicture(recording);
    if (isStopped) return;
    if (data) {
      picture = URL.createObjectURL(data);
      backdrop.style.backgroundImage = `url("${picture}")`;
    }
    isLoadingPicture = false;
    update();
  }

  async function remove() {
    if (await askAndDelete(recording) && !isStopped) location.hash = '#/recordings';
  }

  function update() {
    if (!recording) {
      recording = find();
      if (recording) loadDetails();
      else loader.check();
    }
    if (!recording) {
      return render(element, header({ back: '#/recordings' }),
        connectionPlaceholder() ?? (state.isLoadingRecordings ? spinner(t('Lade Aufnahmen …')) : placeholder('film', t('Keine Aufnahmen'))));
    }
    // With a known picture size there will be a picture, so keep the space for it.
    const showsPicture = picture || (isLoadingPicture && recording.format);
    const format = info?.format ?? recording.format;
    const key = (label, symbol, className, onclick) => button(label, { symbol, className, onclick, 'data-key': label });
    render(element, backdrop,
      header({ back: '#/recordings', actions: iconButton(t('Löschen'), 'trash', remove, 'destructive-text', { 'data-key': 'delete' }) }),
      h('div', { class: `recording-layout${showsPicture ? ' with-picture' : ''}` },
        detailHead(recording.title, recording.folder, info?.shortText),
        showsPicture && h('div', { class: 'picture' }, picture ? h('img', { src: picture, alt: t('Bild aus der Aufnahme') }) : spinner()),
        h('div', { class: 'recording-details' },
          key(t('Aufnahme streamen'), 'play', 'prominent', () => watch({ recording })),
          h('p', { class: 'label' }, t('Am Fernseher')),
          h('div', { class: 'two' },
            key(t('Abspielen'), 'play', 'glass', () => store.play(recording, false)),
            key(t('Von vorn'), 'previous', 'glass', () => store.play(recording, true))),
          h('div', { class: 'card chips' },
            info?.channelName && chip(info.channelName, 'tv'),
            chip(i18n.dateAndTime(recording.date), 'calendar'),
            recording.length && chip(`${recording.length} h`, 'clock'),
            format && chip(`${format.name} · ${format.pixels}`, 'size'),
            recording.isCut && chip(t('Geschnitten'), 'scissors'),
            recording.isNew && chip(t('Noch nicht angesehen'), 'sparkles', 'tinted'),
            recording.hasErrors && chip(t('Mit Empfangsfehlern aufgenommen'), 'warning', 'orange')),
          description(info?.description) ?? (isLoading && spinner()))));
  }

  return {
    element, update,
    destroy() {
      isStopped = true;
      loader.stop();
      if (picture) URL.revokeObjectURL(picture);
    },
  };
}
