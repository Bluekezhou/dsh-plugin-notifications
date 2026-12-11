window.__ModuleLoader__.load({
  id: 'dsh-plugin-notifications',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react');
    const ns = 'dsh-notifications', settings = 'dsh-notifications-settings';
    const copy = {
      zh: { center: '通知中心', unread: '未读', read: '已读', close: '关闭', dismiss: '收起横幅（保留未读）', view: '查看通知', mark: '标为已读', all: '全部标为已读', empty: '目前没有可显示的通知。创建定时提醒时，可指定提前多久显示。', loading: '正在读取通知…', retry: '重新连接', offline: '通知同步中断，正在重试。', failed: '操作失败，请重试。', older: '更早的通知', newer: '较新的通知', link: '打开链接（新标签页）' },
      en: { center: 'Notification center', unread: 'Unread', read: 'Read', close: 'Close', dismiss: 'Dismiss banner (keep unread)', view: 'View notifications', mark: 'Mark as read', all: 'Mark all as read', empty: 'No notifications to show. Choose how early a scheduled reminder appears when you create it.', loading: 'Loading notifications…', retry: 'Reconnect', offline: 'Notification sync interrupted. Retrying.', failed: 'Action failed. Please try again.', older: 'Older notifications', newer: 'Newer notifications', link: 'Open link (new tab)' },
    };
    Object.assign(copy.zh,{clear:'清除已读',clearConfirm:'删除所有已读通知？此操作无法撤销。',cleared:'已清除已读通知。',nothing:'没有可清除的已读通知。',policy:'已读通知保留 {days} 天，最多保留 {max} 条，超出时自动清理最早的通知。'});
    Object.assign(copy.en,{clear:'Clear read',clearConfirm:'Delete all read notifications? This cannot be undone.',cleared:'Read notifications cleared.',nothing:'No read notifications to clear.',policy:'Read notifications are kept for {days} days, up to {max} in total; the oldest are removed automatically.'});
    Object.assign(copy.zh,{unknown:'未读数待同步',saved:'已标为已读。',savedAll:'已全部标为已读。',unchanged:'已是已读状态。',saving:'正在保存…',cache:'正在显示上次同步的通知。'});
    Object.assign(copy.en,{unknown:'Unread count unavailable',saved:'Marked as read.',savedAll:'All marked as read.',unchanged:'Already marked as read.',saving:'Saving…',cache:'Showing previously synced notifications.'});
    // "Unread only" view of the inbox, the default; the page comes filtered from the host.
    Object.assign(copy.zh,{filterLabel:'显示范围',filterAll:'全部',filterUnread:'未读和待提醒',emptyUnread:'目前没有未读或待提醒通知。创建定时提醒时，可指定提前多久显示。'});
    Object.assign(copy.en,{filterLabel:'Show',filterAll:'All',filterUnread:'Unread & upcoming',emptyUnread:'No unread or upcoming reminders. Choose how early a scheduled reminder appears when you create it.'});
    // Read-notice retention, alongside the phone settings in the same section.
    Object.assign(copy.zh,{readDays:'已读通知保留天数',readDaysHint:'标为已读后保留这么多天，到期自动删除；可填 1–365，默认 7。'});
    Object.assign(copy.en,{readDays:'Days to keep read notices',readDaysHint:'Read notices are kept this many days, then deleted automatically. 1–365, default 7.'});
    Object.assign(copy.zh,{preview:'待提醒',due:'提醒时间',settingsSaved:'设置已保存。'});
    Object.assign(copy.en,{preview:'Upcoming',due:'Reminder time',settingsSaved:'Settings saved.'});
    // Levels and the phone leg of each notification.
    Object.assign(copy.zh,{levelInfo:'仅收件箱',levelNotify:'手机通知',levelAlarm:'闹钟',phoneSent:'已推送手机',phonePending:'等待推送手机…',phoneScheduled:'已定时推送手机',phoneFailed:'手机推送失败',phoneSkipped:'免打扰时段，未推送手机',phoneUnconfigured:'未配置手机推送',phoneReadFirst:'推送前已在网页端读过，未推送手机'});
    Object.assign(copy.en,{levelInfo:'Inbox only',levelNotify:'Phone notice',levelAlarm:'Alarm',phoneSent:'Pushed to phone',phonePending:'Waiting to push to phone…',phoneScheduled:'Scheduled for the phone',phoneFailed:'Phone push failed',phoneSkipped:'Quiet hours: not pushed',phoneUnconfigured:'Phone push not configured',phoneReadFirst:'Read on the web before the push; not pushed'});
    // Settings section.
    Object.assign(copy.zh,{settingsTitle:'通知与手机推送',settingsIntro:'notify 和 alarm 级别的通知会同时推送到手机；免打扰时段内 notify 只进收件箱，alarm 照常响。Topic 就是密码，只保存在本机凭据里。',enabled:'启用手机推送',server:'ntfy 服务器',topic:'Topic（即密码）',topicHint:'当前：{masked}。留空保留当前 Topic。',token:'访问令牌（可选，自建服务器用）',quiet:'免打扰时段',quietStart:'开始',quietEnd:'结束',quietOff:'关闭',timeZone:'时区',ackBase:'「知道了」回调地址',ackBaseHint:'手机点「知道了」时访问的 DSH 地址；留空用原生地址。手机需能连到该地址（同一内网或 VPN）。',save:'保存',testNotify:'发送 notify 测试',testAlarm:'发送 alarm 测试',testOk:'已交给推送服务器（回执 {id}）。',testFail:'推送失败：{error}',unconfigured:'尚未启用或未填写 Topic / 服务器，手机推送不会发送。',invalid:'填写有误，请检查后重试。',unavailable:'当前 profile 无法保存这项设置。'});
    Object.assign(copy.en,{settingsTitle:'Notifications and phone push',settingsIntro:'notify and alarm levels also reach your phone. During quiet hours notify stays in the inbox while alarm still rings. The topic is the password and is kept in the local credential store.',enabled:'Enable phone push',server:'ntfy server',topic:'Topic (acts as the password)',topicHint:'Current: {masked}. Leave blank to keep the current topic.',token:'Access token (optional, self-hosted servers)',quiet:'Quiet hours',quietStart:'Start',quietEnd:'End',quietOff:'Off',timeZone:'Time zone',ackBase:'"Acknowledged" callback URL',ackBaseHint:'The DSH address the phone opens when you tap Acknowledged; empty uses the native origin. The phone must reach it (same LAN or VPN).',save:'Save',testNotify:'Send notify test',testAlarm:'Send alarm test',testOk:'Handed to the push server (receipt {id}).',testFail:'Push failed: {error}',unconfigured:'Not enabled, or topic / server missing: nothing will be pushed.',invalid:'Some values are invalid. Check and retry.',unavailable:'This setting cannot be saved in this profile.'});
    function safeLink(url) {
      if (typeof url !== 'string' || !/^https:\/\//i.test(url) || /[\s\\\u0000-\u001f\u007f]/u.test(url)) return null;
      try { const u = new URL(url); return u.protocol === 'https:' && !u.username && !u.password && u.hostname ? u.href : null; } catch { return null; }
    }
    const levelKey = n => n?.level === 'alarm' ? 'levelAlarm' : n?.level === 'notify' ? 'levelNotify' : 'levelInfo';
    const phoneKey = p => !p ? null : p.status==='failed' && p.error==='unconfigured' ? 'phoneUnconfigured' : p.status==='failed' && p.error==='read' ? 'phoneReadFirst' : ({sent:'phoneSent',scheduled:'phoneScheduled',pending:'phonePending',failed:'phoneFailed',skipped:'phoneSkipped'})[p.status] ?? 'phoneFailed';
    // A scheduled notice can come due after newer IDs. Share the host's delivery
    // order (time, ID), not inbox page order, atomically across tabs.
    const delivery = item => item && !item.preview && item.readAt == null ? [Math.max(item.createdAt, item.scheduledAt ?? item.createdAt), item.id] : null;
    const later = (a,b) => a && (!b || a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]));
    async function claim(win, inboxId, stamp) {
      if (typeof inboxId !== 'string' || !inboxId) return false;
      const db = await new Promise((resolve,reject) => {
        const open = win.indexedDB.open('dsh-notification-banners-v2',1);
        open.onupgradeneeded = () => open.result.createObjectStore('seen');
        open.onerror = () => reject(open.error); open.onsuccess = () => resolve(open.result);
      });
      try { return await new Promise((resolve,reject) => {
        const tx=db.transaction('seen','readwrite'), store=tx.objectStore('seen'), read=store.get(inboxId); let claimed=false;
        read.onsuccess=()=>{ if (later(stamp,read.result)) { store.put(stamp,inboxId); claimed=true; } };
        tx.oncomplete=()=>resolve(claimed); tx.onabort=()=>reject(tx.error);
      }); } finally { db.close(); }
    }
    // The "unread only / all" choice outlives the page: Web Storage on this origin keeps
    // the last pick, so a reload (or another tab) opens on the same view. Only an explicit
    // "all" ever leaves the unread default; missing, cleared or unreadable storage, and
    // unknown values, all fall back to unread only.
    const scopeKey = 'dsh-notifications/unread-only', wantsAll = v => v === '0';
    const remembered = store => { try { return !wantsAll(store?.getItem(scopeKey)); } catch { return true; } };
    function inbox(rpc, win) {
      const listeners = new Set();
      const state = { getSnapshot: () => s, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
      let store = null; try { store = win.localStorage || null; } catch { /* Storage blocked: the choice lasts for this page only. */ }
      let s = { open: false, count: null, total: null, readCount: null, retention: null, feedback: null, banner: null, rows: [], next: null, previous: false, unreadOnly: remembered(store), status: 'loading', paging: false, marking: false, failed: false };
      let rev, home, bannerTimer, stack = [], target = [], watch, page, action, timer, backoff = 800, disposed = false;
      const publish = patch => { if (!disposed) { s = { ...s, ...patch }; for (const fn of listeners) fn(); } };
      async function call(method, args, signal) {
        const r = await rpc.call('/api', 'notifications/' + method, { args }, signal);
        if (!r.ok) throw Error(r.error?.code || 'rpc');
        return r.value;
      }
      const list = (query, signal) => call('list', { query }, signal);
      // Every page request carries the view's scope so paging and the home page agree.
      const scope = () => s.unreadOnly ? { unread: true } : {};
      const showPage = (p, path) => { stack = path; publish({ rows: p.items, next: p.nextBefore, previous: path.length > 0, paging: false }); };
      async function navigate(path) {
        target = path; page?.abort(); const request = page = new AbortController();
        if (!path.length) { if (home) showPage(home, []); return; }
        publish({ paging: true, failed: false });
        try {
          const result = await list({ before: path.at(-1), ...scope() }, request.signal);
          if (!request.signal.aborted) showPage(result, path);
        } catch { if (!request.signal.aborted) { target = stack; publish({ paging: false, failed: true }); } }
      }
      function dismiss() { win.clearTimeout(bannerTimer); publish({banner:null}); }
      async function showLive(p,request) {
        const item=p.latestUnread;
        if (!delivery(item) || win.document.hidden || s.open) return;
        try {
          if (!await claim(win,p.inboxId,delivery(item)) || request.signal.aborted || disposed || win.document.hidden || s.open || home?.latestUnread?.id!==item.id) return;
          win.clearTimeout(bannerTimer); publish({banner:item}); bannerTimer=win.setTimeout(dismiss,7000);
        } catch { /* Storage unavailable: retain the bell/list instead of replaying. */ }
      }
      async function sync(request) {
        try {
          let cursor, highWater;
          while (!request.signal.aborted) {
            const p = await list(cursor === undefined ? scope() : { since: cursor, ...scope() }, request.signal);
            if (request.signal.aborted) return;
            if (typeof p.revision !== 'string' || !p.revision) throw Error('revision');
            const changed = rev !== p.revision || p.inboxId !== home?.inboxId;
            const stamp = delivery(p.latestUnread), sameInbox = p.inboxId === home?.inboxId;
            const live = cursor !== undefined && sameInbox && later(stamp, highWater);
            if (!sameInbox || later(stamp, highWater)) highWater = stamp;
            cursor = rev = p.revision; home = p; backoff = 800;
            if (changed || s.status !== 'ready') {
              if (s.banner && s.banner.id !== p.latestUnread?.id) dismiss();
              publish({ status: 'ready', count: p.unreadCount, total: p.totalCount ?? null, readCount: p.readCount ?? (p.totalCount == null ? null : p.totalCount - p.unreadCount), retention: p.retention ?? null });
              if (live) void showLive(p,request);
              if (target.length) void navigate(target); else showPage(p, []);
            }
          }
        } catch (err) {
          if (request.signal.aborted) return;
          if (/remote-access\/denied|HTTP (401|403)\b/.test(err.message)) {
            page?.abort(); action?.abort(); home = rev = undefined; target = stack = []; win.clearTimeout(bannerTimer);
            publish({ open:false, rows:[], next:null, previous:false, count:0, banner:null, marking:false, paging:false });
          }
          publish({ status: 'offline', count: null, banner: null }); timer = win.setTimeout(restart, backoff); backoff = Math.min(backoff * 2, 15000);
        }
      }
      function restart() { if (disposed) return; win.clearTimeout(timer); watch?.abort(); watch = new AbortController(); void sync(watch); }
      function visible() { if (!win.document.hidden) restart(); }
      async function mark(id) {
        if (s.status !== 'ready' || s.marking || disposed) return;
        if (id == null ? !s.count : s.rows.some(n => n.id === id && n.preview)) return;
        const req = action = new AbortController(); publish({ marking: true, failed: false, feedback: null });
        try { const result = await call(id == null ? 'markAllRead' : 'markRead', id == null ? {} : { id }, req.signal); if (!req.signal.aborted) { publish({feedback:result.changed ? (id == null ? 'savedAll' : 'saved') : 'unchanged'}); restart(); } }
        catch { if (!req.signal.aborted) publish({ failed: true }); }
        finally { if (!req.signal.aborted) publish({ marking: false }); }
      }
      async function clear(question) {
        if (s.status !== 'ready' || s.marking || disposed || !win.confirm(question)) return;
        const req = action = new AbortController(); publish({ marking: true, failed: false, feedback: null });
        try { const result = await call('clearRead', {}, req.signal); if (!req.signal.aborted) { publish({feedback:result.changed ? 'cleared' : 'nothing'}); target = []; restart(); } }
        catch { if (!req.signal.aborted) publish({ failed: true }); }
        finally { if (!req.signal.aborted) publish({ marking: false }); }
      }
      function offline() { watch?.abort(); win.clearTimeout(timer); publish({status:'offline', count:null, banner:null}); }
      // Switching the view drops the cached pages and pulls a fresh baseline: the
      // previous revision would only describe the other scope's home page.
      function filter(only) {
        if (disposed || s.unreadOnly === !!only) return;
        try { store?.setItem(scopeKey, only ? '1' : '0'); } catch { /* Storage full or blocked: keep the choice for this page only. */ }
        publish({ unreadOnly: !!only, rows: [], next: null, previous: false, paging: false, failed: false, status: 'loading' });
        home = rev = undefined; target = stack = []; restart();
      }
      // Another tab changed the remembered scope, or cleared it: follow along.
      function follow(e) { if (e.key === scopeKey || e.key === null) filter(e.newValue !== '0'); }
      win.addEventListener('storage', follow); win.addEventListener('offline', offline); win.addEventListener('online', restart); win.addEventListener('pageshow', restart); win.document.addEventListener('visibilitychange', visible); restart();
      return { state, restart, mark, clear, filter, open() { publish({ open: true, failed: false, feedback:null }); }, viewBanner(b) {
          // Use the clicked card, not a potentially newer banner. An exclusive cursor
          // positions the selected record first, even when it lies outside page one.
          dismiss(); publish({open:true, failed:false,feedback:null});
          if (home?.items[0]?.id === b.id) return navigate([]);
          const path = [b.id + 1]; showPage({items:[b], nextBefore:null},path); return navigate(path);
        }, close() { publish({ open: false }); void navigate([]); },
        dismiss,
        older() { if (!s.paging && s.next) return navigate([...stack, s.next]); }, newer() { if (!s.paging) return navigate(stack.slice(0,-1)); },
        dispose() { disposed = true; watch?.abort(); page?.abort(); action?.abort(); win.clearTimeout(timer); win.clearTimeout(bannerTimer); listeners.clear(); win.removeEventListener('storage', follow); win.removeEventListener('offline', offline); win.removeEventListener('online', restart); win.removeEventListener('pageshow', restart); win.document.removeEventListener('visibilitychange', visible); },
      };
    }
    const css = `
      .dsh-n-bell,.dsh-n button{cursor:pointer;font:inherit;color:inherit;border:0;border-radius:8px;background:transparent;padding:7px 10px;min-height:32px}
      .dsh-n-bell{display:inline-grid;place-items:center;position:relative;width:28px;height:28px;min-height:28px;padding:0;border-radius:6px;color:var(--dsw-alias-label-secondary)}
      .dsh-n-bell:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)} .dsh-n button:hover{background:var(--dsw-alias-bg-layer-2)} .dsh-n button:disabled{opacity:.55;cursor:default}
      .dsh-n-badge{position:absolute;inset:-3px -4px auto auto;border-radius:10px;padding:0 4px;line-height:15px;font-size:10px;font-weight:700;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
      .dsh-n{box-sizing:border-box;font:inherit;font-size:14px;line-height:1.45;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;overflow-wrap:anywhere;pointer-events:auto}
      .dsh-n-banner{position:absolute;inset-block-start:var(--dsh-frame-overlay-top,16px);inset-inline-end:12px;width:min(360px,calc(100% - 24px));padding:12px}
      .dsh-n-dialog{position:fixed;margin:auto;padding:0;width:min(500px,calc(100vw - 24px));max-height:min(76dvh,660px);overflow:auto;overscroll-behavior:contain}
      .dsh-n-dialog::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 28%,transparent)}
      .dsh-n header,.dsh-n footer,.dsh-n-tools{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
      .dsh-n header,.dsh-n footer,.dsh-n article,.dsh-n-msg{padding:12px 16px;margin:0}.dsh-n header{position:sticky;top:0;background:var(--dsw-alias-bg-overlay);border-bottom:1px solid var(--dsw-alias-border-l1)}
      .dsh-n h2,.dsh-n h3{margin:0;font-size:1em}.dsh-n h2{font-size:1.12em}.dsh-n article+article{border-top:1px solid var(--dsw-alias-border-l1)}
      .dsh-n small{color:var(--dsw-alias-label-secondary)}.dsh-n p{white-space:pre-wrap;margin:6px 0}.dsh-n a{color:var(--dsw-alias-brand-primary)}.dsh-n-banner h3,.dsh-n-banner p{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
      .dsh-n-bell,.dsh-n button,.dsh-n a{touch-action:manipulation}.dsh-n-dialog{scroll-padding-block-start:72px}.dsh-n :focus-visible,.dsh-n-bell:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .dsh-n-tag{display:inline-block;padding:0 6px;border-radius:6px;font-size:11px;line-height:18px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}.dsh-n-tag-alarm{color:var(--dsw-alias-brand-primary);border-color:currentColor}
      .dsh-n-phone-failed{color:var(--dsw-alias-label-primary)}
      .dsh-n-seg{display:inline-flex;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;overflow:hidden}
      .dsh-n-seg button{border-radius:0;padding:4px 10px;min-height:28px;font-size:13px;color:var(--dsw-alias-label-secondary)}
      .dsh-n-seg button+button{border-left:1px solid var(--dsw-alias-border-l2)} .dsh-n-seg button:hover{color:var(--dsw-alias-label-primary)}
      .dsh-n-seg .dsh-n-seg-on,.dsh-n-seg .dsh-n-seg-on:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent);color:var(--dsw-alias-brand-primary);font-weight:600}
      /* Settings typography follows the native settings pages: body 14/22, section title 16/24,
         field labels 13/500, hints 12/18 in label-tertiary; every size comes from the theme's
         --dsw-font-* tokens so the user's font family and the palette apply here too. */
      .dsh-n-settings{max-width:40rem;overflow-wrap:anywhere;font:var(--dsw-font-s-14);color:var(--dsw-alias-label-primary)}
      .dsh-n-settings h2{font:var(--dsw-font-base-strong-16);margin:0 0 8px}
      .dsh-n-settings p{font:var(--dsw-font-xs-13);color:var(--dsw-alias-label-tertiary);margin:0 0 12px}.dsh-n-settings p[role]{font:var(--dsw-font-s-14);color:var(--dsw-alias-label-primary)}.dsh-n-settings p[role=alert]{color:var(--dsw-alias-state-error-primary)}
      .dsh-n-settings small{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary)}
      .dsh-n-settings label{display:grid;grid-template-columns:minmax(9rem,14rem) 1fr;align-items:center;gap:8px;margin:8px 0;font:var(--dsw-font-xs-strong-13)}.dsh-n-settings .dsh-n-settings-row>span{font:var(--dsw-font-xs-strong-13)}.dsh-n-settings input[type=text],.dsh-n-settings input[type=password],.dsh-n-settings input[type=number]{font:var(--dsw-font-xs-13);padding:6px 8px;min-width:0;color:inherit;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:6px}
      .dsh-n-settings input[type=number]{width:6rem}
      .dsh-n-settings .dsh-n-settings-check{display:flex;align-items:center;gap:8px;margin:8px 0}.dsh-n-settings .dsh-n-settings-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}.dsh-n-settings .dsh-n-settings-row input{width:6rem}
      .dsh-n-settings button{font:inherit;color:inherit;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);padding:6px 12px;min-height:34px;cursor:pointer}.dsh-n-settings button:disabled{opacity:.55;cursor:default}
      @media(any-pointer:coarse){.dsh-n-bell,.dsh-n button,.dsh-n a{box-sizing:border-box;min-width:44px;min-height:44px}.dsh-n a{display:inline-flex;align-items:center}.dsh-n-settings input[type=text],.dsh-n-settings input[type=password],.dsh-n-settings input[type=number]{font-size:16px}}
    `;
    const btn = (text, fn, opts = {}) => h('button', { type:'button', onClick:fn, ...opts }, text);
    // A two-state segmented control: exactly one option is pressed at any time.
    const seg = (t, api, s) => h('span', { className:'dsh-n-seg', role:'group', 'aria-label':t('filterLabel') },
      btn(t('filterAll'), () => api.filter(false), { 'aria-pressed':!s.unreadOnly, className:s.unreadOnly ? undefined : 'dsh-n-seg-on' }),
      btn(t('filterUnread'), () => api.filter(true), { 'aria-pressed':s.unreadOnly, className:s.unreadOnly ? 'dsh-n-seg-on' : undefined }));
    function Bell({ t, useInbox, api }) {
      const count = useInbox(s => s.count); const label = `${t('center')} · ${count == null ? t('unknown') : `${t('unread')} ${count}`}`;
      return h('button', { id:'dsh-notices-trigger', type:'button', className:'dsh-n-bell', onClick:api.open, title:label, 'aria-label':label, 'aria-haspopup':'dialog' },
        h('svg',{width:20,height:20,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.53,'aria-hidden':true},h('path',{d:'M5 17c2-2 2-4 2-7a5 5 0 0 1 10 0c0 3 0 5 2 7H5ZM10 20a2.5 2.5 0 0 0 4 0',strokeLinejoin:'round',strokeLinecap:'round'})), count>0 && h('span',{className:'dsh-n-badge','aria-hidden':true},count>99?'99+':count));
    }
    function Panel({ t, api, s }) {
      const ref = useRef(null);
      useEffect(() => { const el=ref.current; el.showModal(); return () => { el.close(); if (!document.activeElement || document.activeElement===document.body) document.getElementById('dsh-notices-trigger')?.focus(); }; }, []);
      const rows = s.rows.map(n => {
        const link = safeLink(n.url), date = new Date(n.scheduledAt ?? n.createdAt), phoneKey_ = phoneKey(n.phone);
        return h('article',{key:n.id}, h('div',{className:'dsh-n-tools'}, h('h3',null,n.title), h('span',{className:'dsh-n-tools'}, h('span',{className:n.level==='alarm'?'dsh-n-tag dsh-n-tag-alarm':'dsh-n-tag',title:n.level==='info'?undefined:t(levelKey(n))},t(levelKey(n))), h('small',null,t(n.preview?'preview':n.readAt==null?'unread':'read')))),
          h('small',null,n.scheduledAt!=null && `${t('due')}: `,h('time',{dateTime:date.toISOString()},date.toLocaleString(document.documentElement.lang || undefined)), phoneKey_ && [' · ', h('span',{className:phoneKey_==='phoneFailed'?'dsh-n-phone-failed':undefined,title:n.phone?.error??undefined}, t(phoneKey_))]),
          n.body && h('p',null,n.body),
          h('div',{className:'dsh-n-tools'}, link && h('a',{href:link,target:'_blank',rel:'noopener noreferrer','aria-label':`${t('link')} · ${n.title} · ${new URL(link).host}`},t('link'),' · ',new URL(link).host), !n.preview && n.readAt==null && btn(t('mark'),()=>api.mark(n.id),{disabled:s.marking||s.status!=='ready','aria-label':`${t('mark')} · ${n.title}`})));
      });
      return h('dialog',{ref,className:'dsh-n dsh-n-dialog','aria-labelledby':'dsh-n-title',onCancel:e=>{e.preventDefault();api.close();}},
        h('header',null,h('h2',{id:'dsh-n-title'},t('center')),btn(t('close'),api.close,{autoFocus:true})),
        h('div',{className:'dsh-n-tools dsh-n-msg'},h('span',null,s.count==null?t('unknown'):`${t('unread')} · ${s.count}`),seg(t,api,s),h('span',{className:'dsh-n-tools'},btn(t('all'),()=>api.mark(),{disabled:!s.count||s.marking}),btn(t('clear'),()=>api.clear(t('clearConfirm')),{disabled:s.status!=='ready'||s.marking||!s.readCount}))),
        h('div',{role:'status','aria-live':'polite'},(s.marking||s.feedback) && h('p',{className:'dsh-n-msg'},t(s.marking?'saving':s.feedback))),
        s.status==='offline' && h('div',{className:'dsh-n-msg',role:'status'},t('offline'),' ',s.rows.length>0 && t('cache'),' ',btn(t('retry'),api.restart)), s.failed && h('div',{className:'dsh-n-msg',role:'alert'},t('failed')),
        !rows.length && s.status!=='offline' && h('div',{className:'dsh-n-msg',role:'status'},t(s.status==='loading'?'loading':s.unreadOnly?'emptyUnread':'empty')),
        rows, (s.previous || s.next) && h('footer',null,btn(t('newer'),api.newer,{disabled:s.paging||!s.previous}),btn(t('older'),api.older,{disabled:s.paging||!s.next})),
        s.retention && h('p',{className:'dsh-n-msg'},h('small',null,t('policy').replace('{days}',s.retention.readDays).replace('{max}',s.retention.maxItems))));
    }
    function Overlay({ t, useInbox, api }) {
      const s = useInbox(s => s), b = s.banner;
      return h(require('react').Fragment,null,h('style',null,css), s.open ? h(Panel,{t,api,s}) : b && h('aside',{className:'dsh-n dsh-n-banner','aria-label':t('center')},
        h('div',{role:'status'},h('small',null,t('unread'),' · ',s.count,' · ',t(levelKey(b))),h('h3',null,b.title),b.body && h('p',null,b.body)),h('div',{className:'dsh-n-tools'},btn(t('view'),()=>api.viewBanner(b),{'aria-label':`${t('view')} · ${b.title}`}),btn('×',api.dismiss,{'aria-label':t('dismiss'),title:t('dismiss')}))));
    }
    // A web-only change must not touch the credential store (even if no topic exists).
    function settingsPatch(form, config) {
      const patch = {};
      for (const key of ['readDays','enabled','server','timeZone','quietStart','quietEnd','ackBase']) {
        const numeric = key === 'readDays';
        const value = numeric ? Number(form[key]) : form[key];
        if (numeric && (form[key] === '' || !Number.isInteger(value) || value < 1 || value > 365)) throw Error('input-invalid');
        if (value !== (config[key] ?? '')) patch[key] = value;
      }
      if (form.topic !== '') patch.topic = form.topic;
      if (form.token !== '') patch.token = form.token;
      return patch;
    }
    // Settings → Notifications: inbox retention, phone channel, quiet hours, and live test pushes.
    // Every operation is the owner-only Host method behind it; the panel adds no logic.
    function Settings({ t, rpc }) {
      const [config, setConfig] = useState(null), [form, setForm] = useState(null), [busy, setBusy] = useState(false), [message, setMessage] = useState(null);
      const abort = useRef(null);
      const run = async (fn) => {
        if (busy) return; const ctl = abort.current = new AbortController(); setBusy(true); setMessage(null);
        try { const value = await fn(ctl.signal); if (!ctl.signal.aborted) return value; }
        catch (err) { if (!ctl.signal.aborted) setMessage({ kind: 'error', key: /remote-access\/denied|HTTP (401|403)\b/.test(err.message) ? 'failed' : /input-invalid/.test(err.message) ? 'invalid' : /unavailable/.test(err.message) ? 'unavailable' : 'failed' }); }
        finally { if (!ctl.signal.aborted) setBusy(false); }
      };
      useEffect(() => { const ctl = new AbortController(); (async () => {
        try { const r = await rpc.call('/api', 'notifications/phoneConfig', { args: {} }, ctl.signal); if (!r.ok) throw Error(r.error?.code || 'rpc'); if (!ctl.signal.aborted) setConfig(r.value); }
        catch (err) { if (!ctl.signal.aborted) setMessage({ kind: 'error', key: 'failed' }); }
      })(); return () => ctl.abort(); }, [rpc]);
      useEffect(() => { if (config) setForm({ readDays: config.readDays, enabled: config.enabled, server: config.server, topic: '', token: '', quietStart: config.quietStart, quietEnd: config.quietEnd, timeZone: config.timeZone, ackBase: config.ackBase ?? '' }); }, [config]);
      if (!form) return h('section', { className: 'dsh-n-settings', id: settings }, h('style', null, css), h('h2', null, t('settingsTitle')), h('p', { role: 'status' }, t(message?.key ?? 'loading')));
      const field = (key, label, props = {}) => h('label', null, h('span', null, t(label)), h('input', { type: props.type ?? 'text', value: form[key], disabled: busy, autoComplete: 'off', spellCheck: false, ...props, onChange: e => setForm({ ...form, [key]: e.target.value }) }));
      const save = () => run(async signal => {
        const patch = settingsPatch(form, config);
        const r = await rpc.call('/api', 'notifications/savePhone', { args: { patch } }, signal);
        if (!r.ok) throw Error(r.error?.code || 'rpc');
        if (!signal.aborted) { setConfig(r.value); setMessage({ kind: 'ok', key: 'settingsSaved' }); }
      });
      const test = level => run(async signal => {
        const r = await rpc.call('/api', 'notifications/test', { args: { input: { level } } }, signal);
        if (!r.ok) throw Error(r.error?.code || 'rpc');
        if (signal.aborted) return;
        setMessage(r.value.ok ? { kind: 'ok', text: t('testOk').replace('{id}', r.value.receipt ?? '—') } : { kind: 'error', text: r.value.error === 'unconfigured' ? t('unconfigured') : t('testFail').replace('{error}', r.value.error ?? '') });
      });
      return h('form', { className: 'dsh-n-settings', id: settings, onSubmit: e => { e.preventDefault(); void save(); } }, h('style', null, css), h('h2', null, t('settingsTitle')), h('p', null, t('settingsIntro')),
        config && !config.configured && h('p', { role: 'status' }, t('unconfigured')),
        message && h('p', { role: message.kind === 'error' ? 'alert' : 'status' }, message.text ?? t(message.key)),
        field('readDays', 'readDays', { type: 'number', required: true, min: 1, max: 365, step: 1 }), h('p', null, h('small', null, t('readDaysHint'))),
        h('div', { className: 'dsh-n-settings-check' }, h('input', { id: settings + '-enabled', type: 'checkbox', checked: form.enabled, disabled: busy, onChange: e => setForm({ ...form, enabled: e.target.checked }) }), h('label', { htmlFor: settings + '-enabled' }, t('enabled'))),
        field('server', 'server', { placeholder: 'https://ntfy.sh' }),
        field('topic', 'topic', { type: 'password', placeholder: 'dsh-…', autoComplete: 'new-password' }),
        h('p', null, h('small', null, t('topicHint').replace('{masked}', config?.topicMasked ?? ''))),
        field('token', 'token', { type: 'password', autoComplete: 'new-password' }),
        h('div', { className: 'dsh-n-settings-row' }, h('span', null, t('quiet')), field('quietStart', 'quietStart', { placeholder: '23:00', 'aria-label': t('quietStart') }), h('span', null, '–'), field('quietEnd', 'quietEnd', { placeholder: '07:00', 'aria-label': t('quietEnd') }), h('small', null, config?.quiet ? '' : t('quietOff'))),
        field('timeZone', 'timeZone', { placeholder: 'Asia/Shanghai' }),
        field('ackBase', 'ackBase', { placeholder: 'http://172.21.80.197:7891' }), h('p', null, h('small', null, t('ackBaseHint'))),
        h('div', { className: 'dsh-n-settings-row' }, btn(t('save'), undefined, { disabled: busy, type: 'submit' }), btn(t('testNotify'), () => test('notify'), { disabled: busy || !config?.configured }), btn(t('testAlarm'), () => test('alarm'), { disabled: busy || !config?.configured })));
    }
    return { inject:['slots','locale','connection'], apply(ctx) {
      ctx.effect(() => ctx.locale.register(ns,copy)); let api;
      ctx.effect(() => { api=inbox(ctx.connection.rpc,window); return api.dispose; });
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({ name:'settings.section', id:settings, order:30, label:()=>ctx.locale.bind(ns)('settingsTitle') }, SettingsPanel)));
      function SettingsPanel() { return h(Settings, { t: ctx.locale.bind(ns), rpc: ctx.connection.rpc }); }
      for(const [name,component] of [['conversation.session.header.utilities',Bell],['shell.overlay',Overlay]]) ctx.slots.inject(name,()=>ctx.slots.register({ name,id:ns,order:component===Bell?-1000:50,locale:ns,inject:()=>({hooks:{inbox:api.state},api}) },component));
    } };
  },
});
