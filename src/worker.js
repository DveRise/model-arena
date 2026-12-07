import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
let vm, deadline;
function evaluate(source) {
    const result = vm.evalCode(source, 'strategy.js');
    if (result.error) {
        // Do not inspect arbitrary properties or getters on a guest exception.
        result.error.dispose();
        throw Error('代码执行失败或超过 50ms，请检查语法、返回值及循环');
    }
    return result.value;
}
self.onmessage = async ({data}) => {
    try {
        if (data.init !== undefined) {
            const wasm = await newQuickJSWASMModuleFromVariant(variant);
            vm = wasm.newContext();
            vm.runtime.setMemoryLimit(12 * 1024 * 1024);
            vm.runtime.setMaxStackSize(256 * 1024);
            vm.runtime.setInterruptHandler(() => performance.now() > deadline);
            deadline = performance.now() + 50;
            evaluate('const memory = Object.create(null);\n' + data.init + '\n;if(typeof decide !== "function") throw Error();').dispose();
            self.postMessage({ok:true});
        } else {
            deadline = performance.now() + 50;
            const value = evaluate('(s=>{const a=decide(s,memory); if(!a || !Number.isFinite(a.x)||!Number.isFinite(a.y) || [a.split,a.eject].some(v=>v!==undefined && typeof v!=="boolean")) throw Error(); return JSON.stringify([a.x,a.y,a.split===true,a.eject===true]);})(' + JSON.stringify(data.state) + ')');
            try {
                const [x,y,split,eject] = JSON.parse(vm.getString(value));
                if (![x,y].every(Number.isFinite) || typeof split!=='boolean' || typeof eject!=='boolean') throw Error();
                self.postMessage({ok:true,action:{x,y,split,eject}});
            } finally { value.dispose(); }
        }
    } catch (e) { self.postMessage({ok:false,error:e.message || '策略返回格式有误'}); }
};
