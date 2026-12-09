import { WorkerEntrypoint } from 'cloudflare:workers';
import { handleLittlePinkMenStore } from './store.mjs';

export { default } from './worker.mjs';

export class LittlePinkMenStore extends WorkerEntrypoint {
  fetch(request) {
    return handleLittlePinkMenStore(request, this.env);
  }
}
