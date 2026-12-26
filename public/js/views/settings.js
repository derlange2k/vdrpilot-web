// Tab "Einstellungen": overview with four sub-screens.

import { t, compareNames } from '../i18n.js';
import { server } from '../api.js';
import * as store from '../store.js';
import { settings, state } from '../store.js';
import { button, h, header, icon, render, spinner } from '../ui.js';

const PLUGIN_PORT = 3080, HTTPS_PORT = 443;
const accents = { blue: 'Blau', teal: 'Türkis', green: 'Grün', orange: 'Orange', red: 'Rot', pink: 'Pink', purple: 'Violett', indigo: 'Indigo' };

export const settingsScreen = (page) => ({ server: serverScreen, appearance, remote, timers }[page] ?? overview)();

const screen = (title, ...content) => h('div', { class: 'screen narrow' }, header({ title, back: '#/settings' }), content);
const group = (title, rows, footer) => h('section', { class: 'group' }, title && h('h2', null, title), h('div', { class: 'rows' }, rows), footer && h('p', { class: 'footer' }, footer));
const row = (title, control) => h('label', { class: 'form-row' }, h('span', null, title), control);
const toggle = (title, checked, onchange) => row(title, h('input', { type: 'checkbox', role: 'switch', checked, onchange: (event) => onchange(event.target.checked) }));

function overview() {
  const element = h('div', { class: 'screen narrow' });
  const link = (title, symbol, page, value) => h('a', { class: 'form-row link', href: `#/settings/${page}`, 'data-key': page }, icon(symbol), h('span', null, title), value && h('em', null, value), icon('right'));
  const update = () => render(element, header({ title: t('Einstellungen'), large: true }), group(undefined, [
    link(t('VDR Server'), 'server', 'server', { connected: t('Verbunden'), failed: t('Keine Verbindung') }[state.connection]),
    link(t('Darstellung'), 'palette', 'appearance', t(accents[settings.accent])),
    link(t('Fernbedienung'), 'remote', 'remote'),
    link(t('Timer'), 'timer', 'timers'),
  ]));
  return { element, update };
}

function appearance() {
  const value = h('em');
  const swatches = Object.entries(accents).map(([name, title]) => h('button', {
    type: 'button', class: 'swatch', 'data-accent': name, title: t(title), 'aria-label': t(title), onclick: () => store.set('accent', name),
  }, icon('check')));
  const update = () => {
    value.textContent = t(accents[settings.accent]);
    for (const swatch of swatches) swatch.setAttribute('aria-pressed', String(swatch.dataset.accent === settings.accent));
  };
  const clips = h('div');
  const updateClips = () => render(clips, group(t('Aufnahmen'),
    [row(t('Vorschau'), select([['false', t('Standbild')], ['true', t('Kurzer Clip')]], settings.showsClips, (choice) => { store.set('showsClips', choice === 'true'); updateClips(); }))],
    settings.showsClips && t('Clips brauchen das Plugin vdrpilot ab Version 0.13 und je einige hundert KB. Bei „Bewegung reduzieren“ erscheint das Standbild.')));
  updateClips();
  return { element: screen(t('Darstellung'), group(undefined, [h('div', { class: 'form-row' }, h('span', null, t('Akzentfarbe')), value), h('div', { class: 'swatches' }, swatches)]), clips), update };
}

const select = (options, selected, onchange) => h('select', { onchange: (event) => onchange(event.target.value) },
  options.map(([value, title]) => h('option', { value, selected: String(value) === String(selected) }, title)));

function remote() {
  const interval = row(t('Intervall'), select([1, 2, 3, 5, 10, 30].map((s) => [s, `${s} s`]), settings.interval, (value) => store.set('interval', Number(value))));
  const quality = h('em', null, settings.quality);
  const update = () => { interval.hidden = !settings.autoRefresh; };
  return {
    element: screen(t('Fernbedienung'),
      group(t('Fernsehbild'), [toggle(t('Automatisch aktualisieren'), settings.autoRefresh, (on) => store.set('autoRefresh', on)), interval],
        t('Das Bild kommt vom Ausgabegerät des VDR (z. B. softhddevice). Hat der VDR keines, empfängt das Plugin vdrpilot den eingestellten Sender selbst.')),
      group(t('Bildqualität'), [
        row(t('Auflösung'), select(Object.entries(store.resolutions).map(([name, [w, height]]) => [name, `${w} × ${height}`]), settings.resolution, (value) => store.set('resolution', value))),
        h('label', { class: 'form-row' }, h('span', null, t('JPEG-Qualität')), quality, h('input', {
          type: 'range', min: 20, max: 100, step: 5, value: settings.quality,
          oninput: (event) => { quality.textContent = event.target.value; },
          onchange: (event) => store.set('quality', Number(event.target.value)),
        })),
      ])),
    update,
  };
}

function timers() {
  const stepper = (title, name, max, step) => {
    const value = h('em', { 'aria-live': 'polite' });
    const change = (by) => {
      store.set(name, Math.min(Math.max(settings[name] + by, 0), max));
      value.textContent = `${settings[name]} min`;
    };
    change(0);
    const key = (symbol, by, sign) => h('button', { type: 'button', 'aria-label': `${title} ${sign}`, onclick: () => change(by) }, icon(symbol));
    return h('div', { class: 'form-row' }, h('span', null, title), value, h('div', { class: 'stepper' }, key('minus', -step, '−'), key('plus', step, '+')));
  };
  return {
    element: screen(t('Timer'), group(undefined, [stepper(t('Vorlauf'), 'marginBefore', 30, 1), stepper(t('Nachlauf'), 'marginAfter', 60, 5)],
      t('Neue Timer beginnen um den Vorlauf früher und enden um den Nachlauf später als die Sendung laut EPG.'))),
  };
}

// --- VDR server ---

function serverScreen() {
  const status = h('div');
  const form = h('div');
  const search = discovery();
  let config, draft;

  /** Text fields, whose content is only used when "Verbinden" is pressed. */
  const input = (name, attributes) => h('input', {
    value: draft[name], autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', ...attributes,
    oninput: (event) => { draft[name] = event.target.value; check(); },
  });
  let submit;

  const check = () => { submit.disabled = !draft.host.trim() || (draft.https && draft.usesLogin && !draft.user.trim()); };

  function useHTTPS(on) {
    draft.https = on;
    if (on && Number(draft.port) === PLUGIN_PORT) draft.port = String(HTTPS_PORT);
    else if (!on && Number(draft.port) === HTTPS_PORT) draft.port = String(PLUGIN_PORT);
  }

  /** Accepts a whole address like "https://vdr.example.com/" as well. */
  function splitAddress() {
    const text = draft.host.trim();
    draft.host = text;
    if (!/^https?:\/\//i.test(text) || !URL.canParse(text)) return;
    const url = new URL(text);
    draft.host = url.hostname;
    useHTTPS(url.protocol === 'https:');
    if (url.port) draft.port = url.port;
  }

  async function connect() {
    splitAddress();
    const { host, port, https, usesLogin, user, password } = draft;
    submit.disabled = true;
    try {
      await store.configure({
        host, port: Number(port), https, usesLogin: https && usesLogin, user: user.trim(),
        password: password === undefined && config.hasPassword ? undefined : password ?? '',
      });
    } catch (error) {
      store.alert({
        bad_host: t('Das ist keine gültige Adresse.'), bad_port: t('Das ist keine gültige Adresse.'),
        password_required: t('Gib das Passwort für diesen Server noch einmal ein.'),
        cant_save: t('Der Webserver konnte die Einstellungen nicht speichern.'),
      }[error.code] ?? error.message);
    }
    show();
  }

  function show() {
    if (!state.config || state.config.fixed) {
      return render(form, group(t('Adresse'), state.config?.host && [h('div', { class: 'form-row' }, h('span', null, t('Server')), h('em', null, state.config.host))],
        t('Der VDR ist fest eingestellt und lässt sich hier nicht ändern.')), status);
    }
    submit = h('button', { class: 'prominent' }, icon('antenna'), h('span', null, t('Verbinden')));
    const change = (action) => (on) => { action(on); show(); };
    render(form, h('form', { autocomplete: 'on', onsubmit: (event) => { event.preventDefault(); connect(); } },
      group(t('Adresse'), [
        h('div', { class: 'form-row' }, input('host', { type: 'text', inputmode: 'url', placeholder: t('IP-Adresse oder Hostname'), 'aria-label': t('IP-Adresse oder Hostname'), class: 'full', required: true })),
        row(draft.https ? t('Port') : t('vdrpilot-Port'), input('port', { type: 'number', min: 1, max: 65535, required: true })),
        toggle(t('Zugriff über Reverse Proxy'), draft.https, change(useHTTPS)),
      ], draft.https && t('Die App verbindet sich dann über HTTPS. Trage Hostname und Port des Reverse Proxys ein, z. B. Apache.')),
      draft.https && group(undefined, [
        toggle(t('Anmeldung erforderlich'), draft.usesLogin, change((on) => { draft.usesLogin = on; })),
        draft.usesLogin && h('div', { class: 'form-row' }, input('user', { type: 'text', autocomplete: 'off', placeholder: t('Benutzer'), 'aria-label': t('Benutzer'), class: 'full' })),
        draft.usesLogin && h('div', { class: 'form-row' }, input('password', {
          type: 'password', autocomplete: 'new-password', 'aria-label': t('Passwort'), class: 'full', value: draft.password ?? '',
          placeholder: config.hasPassword ? t('Passwort (gespeichert)') : t('Passwort'),
        })),
      ], draft.usesLogin && t('Benutzer und Passwort, die der Reverse Proxy verlangt (Basic-Authentifizierung). Das Passwort wird auf dem Webserver gespeichert.')),
      submit),
    status,
    // The search only finds the plugin itself, not a reverse proxy.
    !draft.https && search.element,
    h('p', { class: 'footer' }, t('Die App braucht das VDR-Plugin vdrpilot (ab Version 0.3, Standard-Port 3080). Die IP-Adresse des Webservers muss in der vdrpilothosts.conf des VDR freigegeben sein oder, falls es diese Datei nicht gibt, in der svdrphosts.conf.')));
    check();
  }

  search.select = (found) => {
    Object.assign(draft, { host: found.host, port: String(found.port), https: false });
    connect();
  };
  search.port = () => Number(draft.port) || PLUGIN_PORT;

  function update() {
    if (config !== state.config || !draft) {
      const isFirst = !draft;
      config = state.config;
      draft = { host: '', port: String(PLUGIN_PORT), https: false, usesLogin: false, user: '', ...config, password: undefined };
      draft.port = String(draft.port);
      show();
      // Search by itself as long as no VDR has been set up.
      if (config && !config.fixed && !config.host) search.start();
      else if (isFirst) search.update();
    }
    render(status, state.connection !== 'notConfigured' && group(t('Status'), [connectionRow(),
      state.serverInfo && h('div', { class: 'form-row' }, h('span', null, t('Server')), h('em', null, state.serverInfo)),
      state.pluginVersion && h('div', { class: 'form-row' }, h('span', null, t('Plugin')), h('em', null, `vdrpilot ${state.pluginVersion}`))]));
  }

  store.refreshServerInfo();
  return { element: screen(t('VDR Server'), form), update, destroy: () => search.stop() };
}

function connectionRow() {
  const host = state.config?.host ?? location.hostname;
  switch (state.connection) {
    case 'connecting': return h('div', { class: 'form-row' }, spinner(t('Verbinde mit %@ …', host)));
    case 'connected': return h('div', { class: 'form-row good' }, icon('check'), h('span', null, t('Verbunden mit %@', host)));
    default: return h('div', { class: 'form-row problem' }, h('strong', null, icon('warning'), t('Keine Verbindung')), h('p', null, state.connectionError),
      button(t('Erneut versuchen'), { onclick: store.connect }));
  }
}

/** Search for VDRs, done by this app's server. */
function discovery() {
  const element = h('div');
  let results = [], abort, hasSearched = false;
  const self = { element, select: undefined, port: undefined, update, start, stop: () => abort?.abort() };

  async function start() {
    self.stop();
    const mine = abort = new AbortController();
    results = [];
    update();
    try {
      await server.discover(self.port(), mine.signal, (found) => {
        results = [...results, found].sort((a, b) => compareNames(a.host, b.host));
        update();
      });
    } catch (error) {
      if (error.name !== 'AbortError') store.alert(error.message);
    }
    if (abort !== mine) return;
    abort = undefined;
    hasSearched = true;
    update();
  }

  function subtitle(found) {
    if (found.accessDenied) return t('%@ · Zugriff verweigert – Freigabe auf dem VDR prüfen', found.host);
    if (found.needsUpdate) return t('%@ · Plugin vdrpilot ist zu alt', found.host);
    return found.version ? `${found.host} · VDR ${found.version}` : found.host;
  }

  function update() {
    render(element, group(t('Im Netzwerk'), [
      results.map((found) => h('button', { type: 'button', class: 'form-row found', title: t('Übernimmt die Adresse und verbindet'), onclick: () => self.select(found) },
        h('span', { class: found.accessDenied || found.needsUpdate ? 'warning' : 'tint' }, icon(found.accessDenied || found.needsUpdate ? 'warning' : 'tv')),
        h('span', null, h('strong', null, found.name ?? found.host), h('small', null, subtitle(found))),
        found.host === state.config?.host && h('span', { class: 'tint' }, icon('check', t('Ausgewählt'))))),
      abort ? h('div', { class: 'form-row' }, spinner(t('Suche im lokalen Netzwerk …')))
        : h('button', { type: 'button', class: 'form-row tint', onclick: start }, icon('search'), h('span', null, t('VDR im Netzwerk suchen'))),
    ], hasSearched && !abort && !results.length && t('Kein VDR gefunden. Prüfe, ob der VDR im selben Netzwerk läuft und das Plugin vdrpilot (ab Version 0.3) auf Port %@ erreichbar ist.', self.port())));
  }
  return self;
}
