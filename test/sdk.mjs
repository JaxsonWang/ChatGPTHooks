import vm from 'node:vm';
import { HOOK_GATES } from '../src/renderer/provider.mjs';

export const [providerGate, reviewGate] = HOOK_GATES;
const sdkSource = `({
  getFeatureGate(name, options) { return {name, value:true, options, details:{reason:'Recognized'}}; },
  checkGate(name) { return true; }
})`;

export function context() { return vm.createContext({ console }); }
export function sdk(scope) { return vm.runInContext(sdkSource, scope); }
