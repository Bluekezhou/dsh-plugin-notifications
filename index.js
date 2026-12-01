import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { startHost } from './host.mjs';

export const inject = ['typertGateway', 'profileContext'];

class Notifications extends TypertRemoteService {
  constructor(ctx, host) {
    super(ctx, 'notifications');
    this.host = host;
    for (const name of ['list', 'markRead', 'markAllRead', 'clearRead']) {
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
}

export async function apply(ctx) {
  let ready;
  ctx.effect(() => {
    ready = startHost(ctx.profileContext.dir);
    return async () => (await ready.catch(() => null))?.close();
  });
  const host = await ready;
  new Notifications(ctx, host);
}
