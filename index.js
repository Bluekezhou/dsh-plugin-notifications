import z from '@deepseek-ai/schemastery';
import {credentialKey} from '@deepseek-ai/dsh-credentials';
import {Remote, RemoteError, TypertRemoteService} from '@deepseek-ai/dsh-typert-protocol';
import {CHANNEL, DAY, DEFAULT_READ_DAYS, makePolicy, RETENTION, startHost} from './host.mjs';
import {LEVELS, normalizeServer} from './wire.mjs';

// The inbox fixes its callback origin at startup. Wait for WebServer before opening it.
export const inject = ['typertGateway', 'profileContext', 'webServer'];
const HHMM = /^(?:(?:[01]\d|2[0-3]):[0-5]\d)?$/;
// The ntfy topic is the only secret that matters (it is the password); it lives in
// the credentials record below, never in the row's config or a Remote answer.
const RECORD = credentialKey('dsh-plugin-notifications', 'phone');
const TOPIC = /^[-_A-Za-z0-9]{1,64}$/;
// Read notices are kept this many days; the settings page may move it within this range.
export const READ_DAYS={min:1,max:365};
export const Config = z.object({
  readRetentionDays:z.natural().min(READ_DAYS.min).max(READ_DAYS.max).default(DEFAULT_READ_DAYS).description('已读通知保留天数（1-365）/ Days to keep read notices (1-365)'),
  phoneEnabled:z.boolean().default(false).description('启用手机推送 / Enable phone push'),
  phoneServer:z.string().default('https://ntfy.sh').description('ntfy 服务器地址 / ntfy server base URL'),
  phoneTimeZone:z.string().default('Asia/Shanghai').description('免打扰时段使用的时区 / IANA zone for quiet hours'),
  phoneQuietStart:z.string().pattern(HHMM).default('').description('免打扰开始 HH:mm，空为关闭 / Quiet hours start, empty disables'),
  phoneQuietEnd:z.string().pattern(HHMM).default('').description('免打扰结束 HH:mm / Quiet hours end HH:mm'),
  phoneAckBase:z.string().default('').description('「知道了」回调基地址，留空用 DSH 原生地址 / Ack callback base URL, empty uses the native origin'),
});
const FIELDS = {readDays:'readRetentionDays', enabled:'phoneEnabled', server:'phoneServer', timeZone:'phoneTimeZone', quietStart:'phoneQuietStart', quietEnd:'phoneQuietEnd', ackBase:'phoneAckBase'};
const mask = topic => typeof topic==='string' && topic.length>8 ? `${topic.slice(0,4)}…${topic.slice(-4)}` : topic ? '••••' : '';

class Notifications extends TypertRemoteService {
  constructor(ctx, host, cfg) {
    super(ctx, 'notifications');
    this.host = host; this.cfg = cfg;
    for (const name of ['list', 'markRead', 'markAllRead', 'clearRead', 'test', 'phoneConfig', 'savePhone']) {
      Remote(Notifications.prototype[name], {kind:'method', name, static:false, private:false,
        addInitializer: init => init.call(this)});
    }
  }

  owner(action) {
    if (this.ctx.invocation?.peer?.principal?.kind !== 'owner') {
      throw new RemoteError('remote-access/denied', 'Notifications require the profile owner.',
        {action:`notifications/${action}`, reason:'owner-only'});
    }
    return this.host;
  }

  async list(query, signal) { return this.owner('list').list(query, signal); }
  async markRead(id) { return this.owner('markRead').markRead(id); }
  async markAllRead() { return this.owner('markAllRead').markAllRead(); }
  async clearRead() { return this.owner('clearRead').clearRead(); }
  // Sends one transient push; quiet hours do not apply because the owner asked for it.
  async test(input = {}, signal) { return this.owner('test').test(typeof input === 'string' ? input : input?.level ?? 'notify', signal); }
  // These two carry the whole settings section (inbox retention and the phone channel).
  async phoneConfig() {
    this.owner('phoneConfig');
    return this.cfg.view();
  }
  async savePhone(patch) {
    this.owner('savePhone');
    return this.cfg.save(patch ?? {});
  }
}

export async function apply(ctx, config = {}) {
  const cfg = Config(config);
  const policy = makePolicy({timeZone:cfg.phoneTimeZone, quietStart:cfg.phoneQuietStart, quietEnd:cfg.phoneQuietEnd});
  // Changing the retention restarts the plugin, so the host reads the applied row once.
  const retention = Object.freeze({...RETENTION, readMs:cfg.readRetentionDays*DAY});
  let origin = null;
  try {origin = ctx.get('webServer')?.getOrigin?.() ?? null;} catch {origin = null;}
  const ackBase = (normalizeServer(cfg.phoneAckBase) || origin || '').replace(/\/$/, '') || null;
  // Resolved lazily: the credential store may register after this plugin applies, and a
  // capture at apply time would leave the phone channel permanently "unconfigured".
  const credentialsOf = () => ctx.get('credentials');
  let channels = [], topic = '', token = '';
  // `c` is the effective config: the applied row, or the row as a pending save will restart it.
  const load = async (c = cfg) => {
    const credentials = credentialsOf();
    let payload = null;
    if (c.phoneEnabled && credentials?.readRecord) {
      const record = await credentials.readRecord(RECORD).catch(() => undefined);
      if (record?.kind === 'grant' && record.payload && typeof record.payload === 'object') payload = record.payload;
    }
    topic = typeof payload?.topic === 'string' && TOPIC.test(payload.topic) ? payload.topic : '';
    token = typeof payload?.token === 'string' ? payload.token : '';
    const server = normalizeServer(c.phoneServer);
    channels = topic && server ? [{name:CHANNEL, type:'ntfy', server, topic, token, ackBase}] : [];
    return channels;
  };
  await load();
  let ready, host;
  ctx.effect(() => {
    ready = startHost(ctx.profileContext.dir, {channels, policy, ackBase, retention});
    return async () => (await ready.catch(() => null))?.close();
  });
  host = await ready;
  // A topic saved later (or removed) takes effect without restarting the host.
  ctx.effect(() => {
    if (typeof ctx.on !== 'function') return () => {};
    const dispose = ctx.on('credentials/record-updated', key => {
      if (key !== RECORD) return;
      void load().then(() => host?.updateChannels(channels)).catch(() => {});
    });
    return () => dispose?.();
  });
  // A credential store that registers after this plugin applied must still load the topic.
  if (typeof ctx.inject === 'function') ctx.inject(['credentials'], () => {
    void load().then(() => host?.updateChannels(channels)).catch(() => {});
  });
  // The phone's "知道了" button lands here without a session: the token is the authority.
  // A handler, not a resource: ntfy's http action POSTs unless the action says GET, and both must work.
  const webServer = ctx.get('webServer');
  if (webServer?.register) {
    ctx.effect(() => webServer.register({kind:'prefix', path:'/notifications/ack', auth:'anonymous', handler: async (req, res) => {
      req.resume(); // drain whatever a POST body carries before answering
      let changed = {changed:0};
      try { changed = host.ack(new URL(req.url, 'http://dsh').pathname.split('/').pop() || ''); } catch { res.writeHead(503, {'content-type':'text/plain; charset=utf-8','cache-control':'no-store'}); return res.end('通知服务暂不可用。'); }
      const head = '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DSH 通知</title><body style="font:16px/1.6 system-ui;margin:15vh 1.5em;color:#222">';
      res.writeHead(200, {'content-type':'text/html; charset=utf-8', 'cache-control':'no-store'});
      res.end(req.method === 'HEAD' ? undefined : head + `<p>${changed.changed ? '已标记为已读，重复提醒已停止。' : '通知未更改：可能尚未到点、已处理或链接无效。'}</p></body></html>`);
    }}));
  }
  const view = (c = cfg) => ({readDays:c.readRetentionDays, enabled:!!c.phoneEnabled, server:c.phoneServer, timeZone:c.phoneTimeZone, quietStart:c.phoneQuietStart, quietEnd:c.phoneQuietEnd,
    ackBase, configured:channels.length>0, topicMasked:mask(topic), tokenSet:!!token, quiet:makePolicy({timeZone:c.phoneTimeZone, quietStart:c.phoneQuietStart, quietEnd:c.phoneQuietEnd}).quiet});
  const save = async patch => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(k => !Reflect.has(FIELDS, k) && !['topic','token'].includes(k))) {
      throw new RemoteError('notifications/input-invalid', 'Unknown phone setting.', {});
    }
    const next = {}; const invalid = msg => new RemoteError('notifications/input-invalid', msg, {});
    for (const [key, field] of Object.entries(FIELDS)) {
      if (!Reflect.has(patch, key)) continue;
      let value = patch[key];
      if (key === 'readDays') { if (typeof value !== 'number' || !Number.isInteger(value) || value<READ_DAYS.min || value>READ_DAYS.max) throw invalid(`readDays must be an integer from ${READ_DAYS.min} to ${READ_DAYS.max}.`); }
      else if (key === 'enabled') { if (typeof value !== 'boolean') throw invalid('enabled must be a boolean.'); }
      else if (key === 'server') { value = normalizeServer(value); if (!value) throw invalid('server must be an http(s) origin.'); }
      else if (key === 'timeZone') { if (typeof value !== 'string' || !value || value.length > 64) throw invalid('timeZone must be an IANA zone.'); }
      else if (key === 'quietStart' || key === 'quietEnd') { if (typeof value !== 'string' || !HHMM.test(value)) throw invalid('quiet hours must be HH:mm.'); }
      else if (key === 'ackBase') { value = value === '' ? '' : normalizeServer(value); if (value === undefined) throw invalid('ackBase must be an http(s) origin.'); }
      next[field] = value;
    }
    const topicIn = Reflect.has(patch, 'topic') ? patch.topic : undefined;
    const tokenIn = Reflect.has(patch, 'token') ? patch.token : undefined;
    if (topicIn !== undefined && (typeof topicIn !== 'string' || (topicIn !== '' && !TOPIC.test(topicIn)))) throw invalid('topic must be 1-64 characters of [-_A-Za-z0-9].');
    if (tokenIn !== undefined && (typeof tokenIn !== 'string' || tokenIn.length > 512 || /[\r\n]/.test(tokenIn))) throw invalid('token is too long or malformed.');
    const credentials = credentialsOf();
    if ((topicIn !== undefined || tokenIn !== undefined) && !credentials) throw new RemoteError('notifications/unavailable', 'This profile has no credential store.', {});
    // Secrets first: a topic change alone must not restart the host; config edits do.
    if (topicIn === '') await credentials.deleteRecord(RECORD);
    else if (topicIn !== undefined || tokenIn !== undefined) {
      await credentials.modifyRecord(RECORD, async () => ({kind:'grant', payload:{topic:topicIn !== undefined ? topicIn : topic, ...(tokenIn !== undefined ? {token:tokenIn} : token ? {token} : {})}}));
    }
    if (Object.keys(next).length) {
      const entry = ctx.fiber?.entry, editor = ctx.get('configEditor');
      if (entry === undefined || editor === undefined) throw new RemoteError('notifications/unavailable', 'Configuration cannot be saved in this profile.', {});
      await editor.edit(entry, current => ({...current, ...next}));
    }
    const merged = {...cfg, ...next};
    await load(merged); host.updateChannels(channels);
    return view(merged);
  };
  new Notifications(ctx, host, {view, save});
}
