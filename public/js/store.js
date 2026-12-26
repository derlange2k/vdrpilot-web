// The state of the app and all actions, like VDRController in the iOS app.

import { vdr, server, VDRError } from './api.js';
import { contains, t } from './i18n.js';

// --- Settings of this browser ---

const defaults = {
  accent: 'blue', autoRefresh: true, interval: 3, resolution: 'medium', quality: 70,
  marginBefore: 2, marginAfter: 10, fillsWidth: false, recordingOrder: 'date', showsClips: true, remotePage: 'navigation', volume: 100,
};

function stored() {
  try {
    return JSON.parse(localStorage.getItem('vdrpilot')) ?? {};
  } catch {
    return {};
  }
}

export const settings = { ...defaults, ...stored() };

export function set(name, value) {
  settings[name] = value;
  try {
    localStorage.setItem('vdrpilot', JSON.stringify(settings));
  } catch {
    // Private windows may not store anything, the setting then lasts until the page is closed.
  }
  emit('settings');
}

export const resolutions = { low: [640, 360], medium: [1024, 576], high: [1280, 720], full: [1920, 1080] };

// --- State ---

export const state = {
  /** notConfigured, connecting, connected or failed */
  connection: 'connecting',
  connectionError: undefined,
  serverInfo: undefined,
  pluginVersion: undefined,
  /** Address of the VDR; undefined if another web server passes the requests on. */
  config: undefined,
  currentChannel: undefined,
  channels: [],
  presentEvents: new Map(),
  presentEventsDate: undefined,
  /** Time selected for "Jetzt", undefined shows the present programmes. */
  guideTime: undefined,
  guideTimeEvents: new Map(),
  timers: [],
  hasLoadedTimers: false,
  recordings: [],
  /** Space for recordings in bytes: total and free (plugin 0.14). */
  disk: undefined,
  isLoadingChannels: false,
  isLoadingRecordings: false,
  /** Address of the last picture and when it was taken. */
  screenshot: undefined,
  screenshotDate: undefined,
  screenshotError: undefined,
};

const listeners = new Set();
let scheduled;

/** Calls `listener` after every change, at most once per frame. Returns a function to stop that. */
export function observe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit() {
  // Not requestAnimationFrame(), which waits while the page is hidden.
  scheduled ??= setTimeout(() => {
    scheduled = undefined;
    for (const listener of [...listeners]) listener();
  }, 0);
}

/** Shows the screen again after a change that isn't part of this state. */
export const changed = () => emit();

function update(changes) {
  Object.assign(state, changes);
  emit();
}

let showAlert = () => {};
export const onAlert = (handler) => { showAlert = handler; };
export const alert = (message) => showAlert(message);

/** Is the player open? The picture of the remote control is covered then. */
export const player = { isActive: () => false };

const vibrate = (pattern) => { if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(pattern); };

// --- Connection ---

/** Increased with every new connection, replies to older requests are ignored. */
let generation = 0;

class Outdated extends Error {}

export const isConfigured = () => state.connection !== 'notConfigured';

const describeInfo = (info) => ({ serverInfo: [`VDR ${info.vdr}`, info.name].filter(Boolean).join(' · '), pluginVersion: info.plugin });

function reset() {
  generation++;
  clearTimeout(followUp);
  if (state.screenshot) URL.revokeObjectURL(state.screenshot);
  requestedGuideTime = undefined;
  lastChannelRefresh = 0;
  update({
    connection: 'connecting', connectionError: undefined, serverInfo: undefined, pluginVersion: undefined, currentChannel: undefined, channels: [],
    presentEvents: new Map(), presentEventsDate: undefined, guideTime: undefined, guideTimeEvents: new Map(),
    timers: [], hasLoadedTimers: false, recordings: [], disk: undefined, screenshot: undefined, screenshotDate: undefined, screenshotError: undefined,
  });
}

export async function start() {
  const config = await server.config();
  update({ config });
  if (config && !config.host) return update({ connection: 'notConfigured' });
  await connect();
}

/** Takes over a new address of the VDR and connects. */
export async function configure(config) {
  const saved = await server.saveConfig(config);
  reset();
  update({ config: saved });
  await connect();
}

export async function connect() {
  const mine = generation;
  update({ connection: 'connecting', connectionError: undefined });
  try {
    const info = await vdr.info();
    if (mine !== generation) return;
    lastChannelRefresh = Date.now();
    update({ connection: 'connected', ...describeInfo(info), currentChannel: info.channel });
  } catch (error) {
    if (mine !== generation) return;
    if (error.code === 'not_configured') update({ connection: 'notConfigured' });
    else update({ connection: 'failed', connectionError: error.message });
  }
}

/** Reads the versions again, the plugin may have been updated in the meantime. */
export async function refreshServerInfo() {
  if (state.connection !== 'connected') return;
  await run(vdr.info).then((info) => update(describeInfo(info))).catch(() => {});
}

/** Runs a request and keeps the state of the connection up to date. */
async function run(request) {
  const mine = generation;
  try {
    const result = await request();
    if (mine !== generation) throw new Outdated();
    if (state.connection !== 'connected') {
      update({ connection: 'connected' });
      if (!state.serverInfo) vdr.info().then((info) => mine === generation && update(describeInfo(info))).catch(() => {});
    }
    return result;
  } catch (error) {
    if (mine !== generation) throw new Outdated();
    if (error instanceof VDRError && error.kind !== 'command') update({ connection: 'failed', connectionError: error.message });
    throw error;
  }
}

/** Shows the error unless the request has become irrelevant. */
function report(error, prefix) {
  if (error instanceof Outdated) return;
  if (!(error instanceof VDRError)) console.error(error);
  alert(prefix ? t(prefix, error.message) : error.message);
}

// --- Remote control ---

let keyQueue = Promise.resolve();
let followUp;

/** Sends a key. Keys are transmitted in the order they were pressed. */
export function press(key) {
  if (!isConfigured()) return alert(t('Bitte zuerst in den Einstellungen die IP-Adresse des VDR eingeben.'));
  vibrate(8);
  const mine = generation;
  keyQueue = keyQueue.then(async () => {
    if (mine !== generation) return;
    try {
      await run(() => vdr.pressKey(key));
    } catch (error) {
      if (error.kind === 'command') report(error);
    }
    refreshSoon();
  });
}

/** Waits until VDR has drawn its menu, then updates picture and channel. */
function refreshSoon() {
  clearTimeout(followUp);
  followUp = setTimeout(async () => {
    await refreshScreenshot();
    await refreshCurrentChannel(true);
  }, 600);
}

let isGrabbing = false;

export async function refreshScreenshot() {
  if (!isConfigured() || isGrabbing || player.isActive()) return;
  isGrabbing = true;
  const [width, height] = resolutions[settings.resolution] ?? resolutions.medium;
  try {
    const picture = await run(() => vdr.picture({ width, height, quality: settings.quality }));
    const url = URL.createObjectURL(picture);
    const mine = generation;
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
    } catch {
      URL.revokeObjectURL(url);
      return update({ screenshotError: t('Das Bild des VDR konnte nicht gelesen werden.') });
    }
    if (mine !== generation) return URL.revokeObjectURL(url);
    const old = state.screenshot;
    update({ screenshot: url, screenshotDate: new Date(), screenshotError: undefined });
    if (old) setTimeout(() => URL.revokeObjectURL(old), 2000);
  } catch (error) {
    if (!(error instanceof Outdated)) update({ screenshotError: error.message });
  } finally {
    isGrabbing = false;
  }
}

let lastChannelRefresh = 0;

/** At most every 15 seconds unless forced. */
export async function refreshCurrentChannel(force = false) {
  if (!force && Date.now() - lastChannelRefresh < 15000) return;
  lastChannelRefresh = Date.now();
  try {
    const { channel } = await run(vdr.info);
    if (channel) update({ currentChannel: channel });
  } catch {
    // Connection problems are already shown.
  }
}

// --- Programme guide ---

export async function loadProgramGuide(reloadChannels = false) {
  if (!isConfigured()) return;
  update({ isLoadingChannels: true });
  try {
    if (!state.channels.length || reloadChannels) update({ channels: await run(vdr.channels) });
    update({ presentEvents: await run(vdr.presentEvents), presentEventsDate: Date.now() });
    if (state.guideTime) await showGuide(state.guideTime);
  } catch (error) {
    // Without channels the view shows the connection problem itself.
    if (state.channels.length || state.connection !== 'failed') report(error);
  } finally {
    update({ isLoadingChannels: false });
  }
}

/** Loads the present programmes again once one has ended, at most every three minutes. */
export async function refreshPresentEventsIfNeeded() {
  const now = Date.now();
  if (!state.presentEventsDate || now - state.presentEventsDate < 180000) return;
  if ([...state.presentEvents.values()].some((event) => event.end <= now)) await loadProgramGuide();
}

/** The latest time asked for, older replies are ignored. */
let requestedGuideTime;

/** Shows the programmes at a time, or the present ones again without a time. */
export async function showGuide(time) {
  requestedGuideTime = time;
  if (!time) return update({ guideTime: undefined, guideTimeEvents: new Map() });
  try {
    const events = await run(() => vdr.eventsAt(time));
    if (requestedGuideTime === time) update({ guideTime: time, guideTimeEvents: events });
  } catch (error) {
    if (requestedGuideTime !== time) return;
    requestedGuideTime = state.guideTime;
    report(error);
  }
}

export function resetGuideTimeIfPassed() {
  if (state.guideTime && state.guideTime <= Date.now()) showGuide(undefined);
}

/** The present programme of the channel or the one at the selected time. */
export const guideEvent = (channel) => (state.guideTime ? state.guideTimeEvents : state.presentEvents).get(channel.id);
export const presentEvent = (channel) => state.presentEvents.get(channel.id);

export async function upcomingEvents(channel) {
  try {
    const events = await run(() => vdr.schedule(channel.id));
    return events.filter((event) => event.end > Date.now()).sort((a, b) => a.start - b.start);
  } catch (error) {
    report(error);
    return [];
  }
}

/** Adds the channels, programmes of unknown ones are left out. */
function withChannels(entries) {
  const channels = new Map(state.channels.map((channel) => [channel.id, channel]));
  return entries.map(({ channelID, event }) => ({ channel: channels.get(channelID), event })).filter((entry) => entry.channel);
}

/** Searches all programmes. Returns { entries, note, failure }, or undefined if it was cancelled. */
export async function searchGuide(text, inDescriptions, signal) {
  try {
    const { entries, hasMore } = await run(() => vdr.search(text, inDescriptions, signal));
    return { entries: withChannels(entries), note: hasMore ? t('Es gibt noch mehr Treffer. Gib mehr Wörter ein, um die Suche einzugrenzen.') : undefined };
  } catch (error) {
    if (error instanceof Outdated || error.name === 'AbortError') return undefined;
    if (error.code !== 'not_found') return { entries: [], failure: error.message };
    // An older plugin: search at least the programmes that are loaded.
    update({ connection: 'connected', connectionError: undefined });
    return {
      entries: state.channels.map((channel) => ({ channel, event: guideEvent(channel) })).filter(({ event }) => event && contains(event.title, text)),
      note: t('Für die Suche im ganzen Programm braucht der VDR das Plugin vdrpilot ab Version 0.17. Bis dahin findet sie nur die Sendungen aus „Jetzt“.'),
    };
  }
}

/** Returns { entries, failure }. */
export async function repeats(channelID, eventID) {
  try {
    return { entries: withChannels(await run(() => vdr.repeats(channelID, eventID))) };
  } catch (error) {
    return { entries: [], failure: error instanceof Outdated ? undefined : error.message };
  }
}

export async function switchTo(channel) {
  try {
    await run(() => vdr.switchChannel(channel));
    update({ currentChannel: channel });
    refreshSoon();
  } catch (error) {
    report(error);
  }
}

/** The next (+1) or previous (-1) channel in the list, starting over at the end. */
export function neighbor(channel, offset) {
  const index = state.channels.findIndex((c) => c.id === channel.id);
  return index < 0 ? undefined : state.channels[(index + offset + state.channels.length) % state.channels.length];
}

// --- Timers ---

export async function loadTimers() {
  if (!isConfigured()) return;
  try {
    update({ timers: await run(vdr.timers), hasLoadedTimers: true });
  } catch {
    // The programme guide remains usable without them.
  }
}

/** The timer that records this programme, allowing for a minute at both ends. */
export const timerFor = (event, channel) => state.timers.find((timer) =>
  timer.channel === channel.id && timer.start && timer.stop
  && timer.start <= event.start.getTime() + 60000 && timer.stop >= event.end.getTime() - 60000);

export async function createTimer(event, channel) {
  const start = new Date(event.start.getTime() - settings.marginBefore * 60000);
  const stop = new Date(event.end.getTime() + settings.marginAfter * 60000);
  try {
    await run(() => vdr.createTimer(channel.id, start, stop, event.title));
    vibrate(20);
  } catch (error) {
    report(error, 'Timer konnte nicht angelegt werden.\n%@');
  }
  await loadTimers();
}

/** Returns the error message if it fails. */
export async function updateTimer(timer, changes) {
  let message;
  try {
    await run(() => vdr.updateTimer(timer, changes));
    vibrate(20);
  } catch (error) {
    if (!(error instanceof Outdated)) message = error.message;
  }
  await loadTimers();
  return message;
}

export async function setTimerActive(timer, isActive) {
  const message = await updateTimer(timer, { isActive });
  if (message) alert(t('Timer konnte nicht geändert werden.\n%@', message));
}

export async function deleteTimer(timer) {
  try {
    await run(() => vdr.deleteTimer(timer));
    vibrate(20);
  } catch (error) {
    report(error, 'Timer konnte nicht gelöscht werden.\n%@');
  }
  await loadTimers();
}

// --- Recordings ---

/** Returns true if the plugin is still reading picture sizes. */
export async function loadRecordings() {
  if (!isConfigured()) return false;
  update({ isLoadingRecordings: true });
  try {
    const { list, isScanning, disk } = await run(vdr.recordings);
    update({ recordings: list, disk });
    return isScanning;
  } catch (error) {
    report(error);
    return false;
  } finally {
    update({ isLoadingRecordings: false });
  }
}

export async function play(recording, fromBeginning) {
  try {
    await run(() => vdr.play(recording, fromBeginning));
    vibrate(20);
    refreshSoon();
  } catch (error) {
    report(error);
  }
}

export async function recordingInfo(recording) {
  try {
    return await run(() => vdr.recordingInfo(recording));
  } catch (error) {
    report(error);
  }
}

export async function deleteRecording(recording) {
  try {
    await run(() => vdr.deleteRecording(recording));
    vibrate(20);
    update({ recordings: state.recordings.filter((r) => r.id !== recording.id) });
    await loadRecordings();
    return true;
  } catch (error) {
    report(error, 'Aufnahme konnte nicht gelöscht werden.\n%@');
    return false;
  }
}
