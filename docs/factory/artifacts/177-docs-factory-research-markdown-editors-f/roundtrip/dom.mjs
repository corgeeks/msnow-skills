import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { pretendToBeVisual: true, url: 'http://localhost/' });
const w = dom.window;
for (const k of Object.getOwnPropertyNames(w)) { if (!(k in globalThis)) { try { globalThis[k] = w[k]; } catch {} } }
globalThis.window = w; globalThis.document = w.document;
try { Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true }); } catch {}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.requestAnimationFrame ??= (f) => setTimeout(f, 0);
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
globalThis.getComputedStyle = w.getComputedStyle.bind(w);
w.matchMedia ??= () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
globalThis.matchMedia = w.matchMedia;
w.Range.prototype.getBoundingClientRect ??= () => ({ x:0,y:0,width:0,height:0,top:0,left:0,right:0,bottom:0 });
w.Range.prototype.getClientRects ??= () => [];
globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
