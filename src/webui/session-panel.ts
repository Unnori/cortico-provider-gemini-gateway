import type { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { SessionView } from './model-settings.ts';
import { svgIcon } from './icons.ts';
import { subscribePanelSync } from './panel-sync.ts';

export function fillSlider(input: HTMLInputElement, text: string) {
  const ratio=(input.valueAsNumber-Number(input.min))/(Number(input.max)-Number(input.min));
  input.style.setProperty('--ggw-fill',`calc(${ratio*100}% + ${7-14*ratio}px)`);
  input.setAttribute('aria-valuetext',text);
}

export function sessionPanel(ctx: WebUiPanelContext) {
  const {ui,signal,scope:{instance:name}}=ctx;
  const doc=ctx.root.ownerDocument;
  const t=(zh:string,en:string,hant=zh)=>ctx.language==='zh'?zh:ctx.language==='zh-Hant'?hant:en;
  const root=ui.h('div','ggw-session');
  const choices=ui.h('div','ggw-modes');
  choices.setAttribute('role','radiogroup');
  choices.setAttribute('aria-label',t('会话模式','Session mode','會話模式'));
  const hint=ui.h('p','tdesc');
  const modes=[
    ['fast','nori-shooting-star',t('高速会话','Fast','高速會話'),t('普通会话可能出现在 Gemini 历史中。最后一次回复后开始计时，闲置到期自动清理。','Regular chats may appear in Gemini history until idle cleanup after the last reply.','一般會話可能出現在 Gemini 歷史中。最後一次回覆後開始計時，閒置到期自動清理。')],
    ['compatible','nori-heart-lock',t('无痕兼容','Private · compatible','無痕相容'),t('实验性临时会话，尽量保留手选模型，可能增加等待时间并影响工具与额度。','Experimental temporary mode for model selection. May affect latency, tools and quota.','實驗性臨時會話，盡量保留手選模型，可能影響速度、工具與額度。')],
    ['native','nori-leaf',t('原生无痕','Private · native','原生無痕'),t('临时会话，Google 可能改用 Auto。换模时仅允许正文。','Temporary chat. Google may switch to Auto; only text is allowed on rerouting.','臨時會話，Google 可能改用 Auto。換模時僅允許正文。')],
  ] as const;
  const radios=modes.map(([id,icon,title])=>{
    const label=ui.h('label');
    const input=ui.h('input');
    input.type='radio';
    input.name=`ggw-mode-${name}`;
    input.value=id;
    input.addEventListener('change',()=>void request('session-update',{robinSessionMode:id}),{signal});
    label.append(input,svgIcon(doc,icon,18),title);
    choices.append(label);
    return input;
  });
  const idle=ui.h('label','ggw-attachment-limit');
  const caption=ui.h('span','ggw-history-media-title');
  caption.append(svgIcon(doc,'nori-star-clock',16),t('闲置清理','Idle cleanup','閒置清理'));
  const slider=ui.h('input');
  Object.assign(slider,{type:'range',min:'5',max:'60',step:'5'});
  const count=ui.h('span','ggw-attachment-count');
  count.setAttribute('aria-hidden','true');
  idle.append(caption,slider,count);
  function minutes(){
    count.textContent=slider.value+t(' 分钟',' min',' 分鐘');
    fillSlider(slider,count.textContent);
  }
  slider.addEventListener('input',minutes,{signal});
  slider.addEventListener('change',()=>void request('session-update',{robinIdleMinutes:slider.valueAsNumber}),{signal});
  const advanced=ui.h('details','ggw-details');
  advanced.append(ui.h('summary',null,t('性能与脱敏诊断','Performance & diagnostics','效能與去識別診斷')));
  const toggles=ui.rowbar();
  const [pool,gzip]=(['robinPool','robinGzip'] as const).map(key=>{
    const input=ui.h('input','connection-switch');
    input.type='checkbox';
    input.addEventListener('change',()=>void request('session-update',{[key]:input.checked}),{signal});
    const field=ui.field(key==='robinPool'?t('连接复用','HTTP/2 reuse','連線復用'):t('长文本压缩','gzip','長文字壓縮'),input);
    field.classList.add('connection-toggle');
    toggles.append(field);
    return input;
  });
  const line=ui.h('p','tdesc');
  const cleanupLine=ui.h('p','tdesc ggw-cleanup');
  cleanupLine.setAttribute('role','status');
  const acknowledge=ui.button(t('已知悉','Acknowledge','已知悉'),{size:'sm',onClick:()=>{
    const lastUncertain=state?.diagnostics?.cleanup?.lastUncertain;
    if (lastUncertain) void request('cleanup-ack',{lastUncertain});
  }});
  acknowledge.hidden=true;
  const message=ui.h('div','ggw-session-msg');
  message.setAttribute('role','status');
  const report=ui.h('textarea');
  report.readOnly=true;
  report.rows=6;
  report.setAttribute('aria-label',t('脱敏报告','Diagnostic report','去識別報告'));
  const copy=ui.button(t('复制脱敏报告','Copy report','複製去識別報告'),{size:'sm',onClick:async()=>{
    try {await navigator.clipboard.writeText(report.value);message.textContent=t('已复制','Copied','已複製');}
    catch {report.select();message.textContent=t('请手动复制','Copy the selected text','請手動複製');}
  }});
  const retry=ui.button(t('重试清理','Retry cleanup','重試清理'),{size:'sm',onClick:()=>void request('cleanup-retry')});
  const actions=ui.rowbar();
  actions.append(ui.button(t('刷新诊断','Refresh','重新整理'),{size:'sm',onClick:()=>void request('session-state')}),retry,copy);
  advanced.append(toggles,ui.h('p','tdesc',t('移除账号或删除实例前请确认清理已完成。删除回执不代表上游彻底抹除数据。','Check cleanup before removing accounts or instances. A deletion receipt does not guarantee complete erasure.','移除帳號或刪除實例前請確認清理已完成。刪除回執不代表上游徹底清除資料。')),actions,report);
  root.append(choices,hint,idle,line,cleanupLine,acknowledge,message,advanced);
  root.hidden=true;
  let version=0;
  let state:SessionView|undefined;
  function render(s:SessionView) {
    root.hidden=!s.available;
    if (!s.available) return;
    choices.hidden=advanced.hidden=false;
    for (const radio of radios) radio.checked=radio.value===s.mode;
    hint.textContent=modes.find(([id])=>id===s.mode)?.[3] ?? t('旧版普通会话，尚未启用闲置清理。选择高速会话后对新会话生效。','Legacy regular chat. Select Fast to enable cleanup for new chats.','舊版普通會話，尚未啟用閒置清理。選擇高速會話後對新會話生效。');
    idle.hidden=s.mode!=='fast';
    slider.value=String(s.minutes);
    minutes();
    pool.checked=!!s.pool;
    gzip.checked=!!s.gzip;
    const {cleanup:c,recent:r}=s.diagnostics ?? {};
    retry.hidden=!c?.failed;
    const info:string[]=[];
    if (r) info.push(`${t('上次请求','Last request','上次請求')} ${r.model} → ${r.attribution ?? '?'} · ${r.verification} · ${r.totalMs} ms`);
    if (r?.migrated) info.push('Hydrogen → Helium');
    line.textContent=info.join('　');
    line.hidden=!info.length;
    line.classList.toggle('ggw-problem',!!r && r.verification!=='confirmed');
    const details:string[]=[];
    if (c && (s.mode==='fast'||c.pending||c.blocked||c.uncertain)) {
      if (c.blocked) details.push(t('清理存储异常，无法读写队列','Cleanup storage unavailable','清理儲存異常，無法讀寫佇列'));
      else if (!c.failed && !c.uncertain) details.push(t('清理正常','Cleanup healthy','清理正常'));
      if (!c.blocked) details.push(t(`待清理 ${c.pending}`,`Pending ${c.pending}`,`待清理 ${c.pending}`));
      if (c.failed) details.push(t(`其中 ${c.failed} 个删除失败，可在诊断中重试`,`${c.failed} deletions failed. Retry in diagnostics.`,`其中 ${c.failed} 個刪除失敗，可在診斷中重試`));
      if (c.lastSuccess) details.push(t('上次清理成功','Last successful cleanup','上次清理成功')+' '+new Date(c.lastSuccess).toLocaleString());
      const cancelled=c.cancelledUnknown??0;
      if (cancelled) {
        details.push(t(`${cancelled} 次请求在收到会话标识前取消，无法确认是否留下记录。可查看 Gemini 历史。`,
          `${cancelled} request(s) cancelled before a conversation ID arrived. Check Gemini history for possible entries.`,
          `${cancelled} 次請求在收到會話識別碼前取消，無法確認是否留下紀錄。可查看 Gemini 歷史。`));
      }
      if (c.uncertain>cancelled) {
        const when=c.lastUncertain?' · '+new Date(c.lastUncertain).toLocaleString():'';
        details.push(t(`${c.uncertain-cancelled} 次请求未能确认会话标识，可查看 Gemini 历史。已知悉仅关闭提醒。`,
          `Unverified conversation IDs: ${c.uncertain-cancelled}. Check Gemini history. Acknowledging only dismisses this notice.`,
          `${c.uncertain-cancelled} 次請求未能確認會話識別碼，可查看 Gemini 歷史。已知悉僅關閉提醒。`)+when);
      } else if (cancelled && c.lastUncertain) {
        details.push(new Date(c.lastUncertain).toLocaleString());
      }
    }
    acknowledge.hidden=!c?.uncertain || !c.lastUncertain;
    cleanupLine.hidden=!details.length;
    cleanupLine.dataset.state=c?.blocked?'blocked':c?.failed?'failed':c?.uncertain && c.uncertain>(c.cancelledUnknown??0)?'uncertain':c?.uncertain?'info':'ok';
    const summary=details.join(' · ');
    if (cleanupLine.textContent!==summary) cleanupLine.textContent=summary;
    report.value=JSON.stringify(s,null,2);
  }
  async function request(method:string,patch:Record<string,unknown>={}) {
    const seq=++version;
    const controls=[...radios,slider,pool,gzip,retry,acknowledge];
    controls.forEach(c=>c.disabled=true);
    message.textContent='';
    try {
      const next=await ctx.invoke<SessionView>(method,[{name,...patch}]);
      if (signal.aborted || seq!==version) return;
      state=next;
      render(next);
    } catch {
      if (signal.aborted || seq!==version) return;
      if (state) render(state);
      else {root.hidden=false;choices.hidden=idle.hidden=advanced.hidden=true;}
      message.textContent=t('会话设置未同步，请重新打开面板。','Session settings unavailable. Reopen the panel.','會話設定未同步，請重新開啟面板。');
    } finally {
      if (!signal.aborted && seq===version) controls.forEach(c=>c.disabled=false);
    }
  }
  subscribePanelSync(e=>{if(e.instanceName===name && e.kind==='gateway') void request('session-state');},signal);
  return {root,sync(next:SessionView) {
    if (!slider.disabled && !signal.aborted && doc.activeElement!==slider) {
      state=next;
      render(next);
    }
  }};
}
