import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { modelSettingsPanel } from './model-panel.ts';
import { isZh } from './panel-common.ts';
import { authPanel } from './account-panel.ts';
import { quotaPanel } from './quota-panel.ts';
import { gatewayPanel } from './connection-panel.ts';
import './style.css';

const connectionAccounts: WebUiPanel = {
  async mount(ctx) {
    const fold=ctx.ui.h('details','ggw-details');
    const connect=ctx.ui.h('div');
    const accounts=ctx.ui.h('div','ggw-accounts');
    fold.append(ctx.ui.h('summary',null,isZh(ctx)?'连接模式与自动地址':'Connection & automatic URL'),connect);
    ctx.root.classList.add('ggw-panel');
    ctx.root.append(fold,accounts);
    let gateway: Awaited<ReturnType<WebUiPanel['mount']>>;
    let loaded=false;
    fold.addEventListener('toggle',async()=>{
      if (!fold.open || loaded || ctx.signal.aborted) return;
      loaded=true;
      gateway=await gatewayPanel.mount({...ctx,root:connect,invoke:<T>(method:string,args?:unknown[]) =>
        ctx.invoke<T>(`connection:${method}`,args).catch(error=>{fold.open=true;throw error;})});
      if (ctx.signal.aborted) gateway?.dispose();
    },{signal:ctx.signal});
    const auth=await authPanel.mount({...ctx,root:accounts});
    return {dispose(){gateway?.dispose();auth?.dispose();}};
  },
};

export default {
  panels: {
    auth: connectionAccounts,
    quota: quotaPanel,
    gateway: gatewayPanel,
    'model-settings': modelSettingsPanel,
  },
} satisfies WebUiClientBundle;
