import { registerMenu } from '../src/bridge/menu.mts';
import menu from '../dist-binary/menu.bin' with { type: 'file' };
import { main } from '../src/phantom.mts';

registerMenu(menu);
await main();
