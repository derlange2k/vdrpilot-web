// Tab "Jetzt": all channels with their present programme, the guide of one channel and
// the details of a programme.

import * as i18n from '../i18n.js';
import { t } from '../i18n.js';
import * as store from '../store.js';
import { state } from '../store.js';
import { button, chip, confirmDialog, contextMenu, h, header, icon, iconButton, placeholder, progress, render, sheet, spinner } from '../ui.js';
import { watch } from './player.js';

const channelAddress = (channel) => `#/now/${encodeURIComponent(channel.id)}`;
const dayName = (date) => (i18n.isSameDay(date, new Date()) ? t('Heute') : t('Morgen'));
const isRunning = (event, now) => event.start <= now && now < event.end;

// --- Shared parts ---

/** Explains why there is nothing to show, or undefined if there is no reason. */
export function connectionPlaceholder() {
  switch (state.connection) {
    case 'notConfigured':
      return placeholder('tv-off', t('Kein VDR eingerichtet'), t('Gib in den Einstellungen die IP-Adresse deines VDR ein.'));
    case 'failed':
      return placeholder('warning', t('Keine Verbindung'), state.connectionError,
        button(t('Erneut versuchen'), { className: 'prominent', onclick: store.connect }));
    case 'connecting':
      return spinner(t('Verbinde …'));
  }
}

export const noResults = (search) => placeholder('search', t('Keine Ergebnisse für „%@“', search), t('Prüfe die Schreibweise oder versuche eine neue Suche.'));

const pendingTimers = new Set();

/** Creates the programme's timer or, after asking, deletes the existing one. */
async function toggleTimer(event, channel) {
  const timer = store.timerFor(event, channel);
  if (timer) {
    const message = timer.isRecording ? t('Die Aufnahme läuft bereits.') : undefined;
    if (await confirmDialog(t('Timer für „%@“ löschen?', event.title), message, t('Timer löschen'))) await store.deleteTimer(timer);
    return;
  }
  const key = `${channel.id} ${event.id}`;
  if (pendingTimers.has(key)) return; // tapped twice
  pendingTimers.add(key);
  try {
    await store.createTimer(event, channel);
  } finally {
    pendingTimers.delete(key);
  }
}

const timerButton = (event, channel) => {
  const timer = store.timerFor(event, channel);
  return iconButton(timer ? t('Timer löschen') : t('Aufnahme planen'), timer ? 'record-on' : 'record', () => toggleTimer(event, channel),
    timer ? 'recording' : 'quiet', { 'data-key': `timer ${event.id}` });
};

const switchButton = (channel) => iconButton(t('Umschalten'), 'tv-play', () => store.switchTo(channel));

/** Runs `action` every minute, on the minute. Returns a function to stop that. */
function everyMinute(action) {
  let timer;
  const wait = () => {
    timer = setTimeout(() => {
      wait();
      action();
    }, 60000 - (Date.now() % 60000) + 50);
  };
  wait();
  return () => clearTimeout(timer);
}

// --- Overview ---

let search = '';

export function nowScreen() {
  const bar = h('div');
  const list = h('div', { class: 'tiles' });
  const overlay = h('div');
  const field = h('input', {
    type: 'search', value: search, placeholder: t('Kanal oder Sendung'), 'aria-label': t('Kanal oder Sendung'),
    oninput: () => { search = field.value.trim(); update(); },
  });
  let wasConnected = false;

  async function load() {
    await store.loadProgramGuide();
    await store.refreshCurrentChannel(true);
    await store.loadTimers();
  }

  function update() {
    const isConnected = state.connection === 'connected';
    if (isConnected && !wasConnected) load();
    wasConnected = isConnected;

    const time = state.guideTime;
    render(bar, header({
      title: time ? t('Was läuft um %@?', i18n.time(time)) : t('Was läuft jetzt?'),
      subtitle: time && dayName(time),
      large: true,
      actions: [
        iconButton(t('Uhrzeit wählen'), 'clock', chooseTime, time ? 'active' : '', { 'data-key': 'time' }),
        iconButton(t('Aktualisieren'), 'refresh', () => store.loadProgramGuide(true), state.isLoadingChannels ? 'busy' : '', { 'data-key': 'refresh' }),
      ],
    }));

    const channels = !search ? state.channels : state.channels.filter((channel) => {
      const event = store.guideEvent(channel);
      return i18n.contains(channel.name, search) || String(channel.number) === search || (event && i18n.contains(event.title, search));
    });
    const now = Date.now();
    render(list, channels.map((channel) => tile(channel, now)));

    let message;
    if (!state.channels.length) {
      message = connectionPlaceholder()
        ?? (state.isLoadingChannels ? spinner(t('Lade Programm …')) : placeholder('tv-off', t('Keine Kanäle')));
    } else if (!channels.length) message = noResults(search);
    render(overlay, message);
  }

  store.resetGuideTimeIfPassed();
  const stop = everyMinute(() => {
    store.resetGuideTimeIfPassed();
    store.refreshPresentEventsIfNeeded();
    update();
  });
  return { element: h('div', { class: 'screen wide' }, bar, h('label', { class: 'search' }, icon('search'), field), list, overlay), update, destroy: stop };
}

/** Channel in bold, programme in the normal weight, times small and grey next to the progress. */
function tile(channel, now) {
  const event = store.guideEvent(channel);
  const isCurrent = channel.id === state.currentChannel?.id;
  const element = h('a', { class: 'tile highlighted', href: channelAddress(channel), 'data-key': channel.id, draggable: 'false' },
    h('div', { class: 'tile-head' },
      h('span', { class: 'number' }, channel.number), h('strong', null, channel.name),
      channel.isRadio && icon('radio', t('Radio')),
      isCurrent && h('span', { class: 'tint' }, icon('tv-play', t('Läuft gerade auf dem VDR')))),
    h('div', { class: `tile-title${event ? '' : ' missing'}` }, event?.title ?? t('Keine Programminformation')),
    h('div', { class: 'times' }, event && [
      h('b', null, i18n.time(event.start)),
      event.start <= now ? progress(event, now) : '–',
      h('span', null, i18n.time(event.end)),
    ]));
  contextMenu(element, () => {
    const current = store.guideEvent(channel);
    const timer = current && store.timerFor(current, channel);
    return [
      { title: t('Live ansehen'), symbol: 'play', action: () => watch({ channel }) },
      { title: t('Umschalten'), symbol: 'tv-play', action: () => store.switchTo(channel) },
      current && { title: timer ? t('Timer löschen') : t('Aufnehmen'), symbol: timer ? 'record-on' : 'record', action: () => toggleTimer(current, channel) },
    ];
  });
  return element;
}

/** Today, or tomorrow if this time has already passed. */
function nextTime(text) {
  const [hours, minutes] = text.split(':').map(Number);
  const date = new Date();
  date.setHours(hours, minutes, 0, 0);
  if (date <= new Date()) {
    date.setDate(date.getDate() + 1);
    date.setHours(hours, minutes, 0, 0);
  }
  return date;
}

function chooseTime() {
  const two = (value) => String(value).padStart(2, '0');
  const selected = state.guideTime;
  const input = h('input', {
    type: 'time', class: 'time', 'aria-label': t('Uhrzeit wählen'), required: true,
    value: selected ? `${two(selected.getHours())}:${two(selected.getMinutes())}` : '20:15',
    oninput: () => describe(),
  });
  const day = h('p');
  const describe = () => { day.textContent = input.value ? dayName(nextTime(input.value)) : ' '; };
  describe();
  const form = h('form', {
    onsubmit: (event) => {
      event.preventDefault();
      dialog.close();
      store.showGuide(nextTime(input.value));
    },
  }, h('h2', null, t('Uhrzeit wählen')), day, input,
    h('button', { class: 'prominent' }, t('Anzeigen')),
    button(t('Jetzt'), { onclick: () => { dialog.close(); store.showGuide(undefined); } }));
  const dialog = sheet(form);
}

// --- Guide of one channel ---

/** Schedules are kept for the way from the list to the details and back. */
const schedules = new Map();

/** Loads what a screen of this channel needs, also if it is the first one shown. */
function channelLoader(channelID, update) {
  const loader = { channel: undefined, events: schedules.get(channelID), isLoading: false, isMissing: false };
  let started = false;
  loader.load = async () => {
    loader.isLoading = true;
    update();
    if (!state.channels.length) await store.loadProgramGuide();
    loader.channel = state.channels.find((c) => c.id === channelID);
    if (loader.channel) {
      loader.events = await store.upcomingEvents(loader.channel);
      schedules.set(channelID, loader.events);
    } else loader.isMissing = state.channels.length > 0;
    loader.isLoading = false;
    update();
    await store.loadTimers();
  };
  loader.check = () => {
    loader.channel ??= state.channels.find((c) => c.id === channelID);
    if (state.connection !== 'connected' || started) return;
    started = true;
    loader.load();
  };
  return loader;
}

export function channelScreen(channelID) {
  const element = h('div', { class: 'screen' });
  const loader = channelLoader(channelID, () => update());

  function update() {
    loader.check();
    const { channel, isLoading } = loader;
    const now = Date.now();
    const events = loader.events?.filter((event) => event.end > now);
    let content;
    if (!channel) content = loader.isMissing ? placeholder('tv-off', t('Der VDR kennt diesen Sender nicht.')) : connectionPlaceholder() ?? spinner(t('Lade Programm …'));
    else if (events?.length) content = days(events).map(([day, list]) => h('section', null, h('h2', { class: 'section' }, icon('calendar'), day), list.map((event) => row(event, channel, now))));
    else if (isLoading || !events) content = connectionPlaceholder() ?? spinner(t('Lade Programm …'));
    else content = placeholder('calendar', t('Keine Programminformation'), t('Für %@ liegen keine EPG-Daten vor.', channel.name));

    render(element,
      header({ back: '#/now', actions: channel && [
        iconButton(t('Aktualisieren'), 'refresh', loader.load, isLoading ? 'busy' : '', { 'data-key': 'refresh' }), switchButton(channel)] }),
      channel && h('div', { class: 'channel-head' },
        h('div', null, h('h1', null, channel.name),
          h('div', { class: 'chips' }, chip(t('Kanal %@', channel.number), 'number'), channel.isRadio && chip(t('Radio'), 'radio'))),
        button(t('Live ansehen'), { symbol: 'play', className: 'prominent', onclick: () => watch({ channel }), 'data-key': 'watch' })),
      content);
  }
  return { element, update, destroy: everyMinute(update) };
}

function days(events) {
  const result = new Map();
  for (const event of events) {
    const key = i18n.startOfDay(event.start).getTime();
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(event);
  }
  return [...result].map(([day, list]) => {
    const date = new Date(day);
    const title = i18n.isSameDay(date, new Date()) ? t('Heute') : i18n.isSameDay(date, i18n.tomorrow()) ? t('Morgen') : i18n.longDay(date);
    return [title, list];
  });
}

function row(event, channel, now) {
  const running = isRunning(event, now);
  return h('div', { class: `card row${running ? ' highlighted' : ''}` },
    h('a', { href: `${channelAddress(channel)}/${event.id}`, 'data-key': `event ${event.id}` },
      h('div', { class: 'when' }, h('b', { class: running ? 'tint' : '' }, i18n.time(event.start)), h('span', null, i18n.time(event.end))),
      h('div', { class: 'what' }, h('strong', null, event.title), event.shortText && h('span', null, event.shortText),
        running && h('div', { class: 'running' }, chip(t('Läuft'), 'live', 'tinted'), progress(event, now)))),
    timerButton(event, channel));
}

// --- Programme ---

export function eventScreen(channelID, eventID) {
  const element = h('div', { class: 'screen' });
  const loader = channelLoader(channelID, () => update());
  if (loader.events) loader.check = () => { loader.channel ??= state.channels.find((c) => c.id === channelID); };
  let known; // remains visible after its end

  function update() {
    loader.check();
    const { channel } = loader;
    const event = known ??= loader.events?.find((e) => String(e.id) === eventID);
    const back = `#/now/${encodeURIComponent(channelID)}`;
    if (!channel || !event) {
      const isMissing = loader.isMissing || (loader.events && !loader.isLoading);
      return render(element, header({ back }),
        isMissing ? placeholder('calendar', t('Keine Programminformation')) : connectionPlaceholder() ?? spinner(t('Lade Programm …')));
    }
    const now = Date.now();
    const running = isRunning(event, now);
    render(element,
      header({ back, actions: [timerButton(event, channel), switchButton(channel)] }),
      detailHead(event.title, `${channel.number}  ${channel.name}`, event.shortText),
      h('div', { class: 'card facts' },
        h('div', { class: 'chips' },
          chip(i18n.shortDay(event.start), 'calendar'),
          chip(`${i18n.time(event.start)} – ${i18n.time(event.end)}`, 'clock'),
          chip(i18n.duration(event.duration), 'hourglass'),
          running && chip(t('Läuft'), 'live', 'tinted')),
        running && progress(event, now)),
      description(event.description),
      h('div', { class: 'bottom-action' }, button(running ? t('Live ansehen') : t('%@ live ansehen', channel.name),
        { symbol: 'play', className: 'prominent', onclick: () => watch({ channel }), 'data-key': 'watch' })));
  }
  return { element, update, destroy: everyMinute(update) };
}

export const detailHead = (title, subtitle, shortText) => h('div', { class: 'detail-head' },
  h('h1', null, title), subtitle && h('p', null, subtitle), shortText && shortText !== title && h('p', { class: 'secondary' }, shortText));

export const description = (text) => text && h('div', { class: 'card description' }, h('h2', null, icon('text'), t('Beschreibung')), h('p', null, text));
