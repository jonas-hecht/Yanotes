import { transport } from './api.ts';
import { Connection } from './connection.ts';
import { deviceName } from './prefs.ts';
import { storage } from './storage.ts';
import { SyncEngine } from './sync.ts';

/** The app's single sync engine and server connection. */
export const engine = new SyncEngine({ transport, storage, device: deviceName });
export const connection = new Connection(engine);
