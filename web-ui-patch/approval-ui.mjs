// 授权预览只在用户打开时读取，避免轮询以及跨群误操作。
export function mountApprovals(getActiveThreadId, base) {
  const dialog = document.createElement('dialog');
  dialog.style.cssText = 'max-width:min(680px,90vw);max-height:80vh;border:1px solid #8888;border-radius:12px;padding:20px;color:CanvasText;background:Canvas;overflow-wrap:anywhere';
  document.body.append(dialog);

  function button(text, handler) {
    const node = document.createElement('button');
    node.type = 'button';
    node.textContent = text;
    node.style.cssText = 'cursor:pointer;padding:5px 10px;border-radius:6px;border:1px solid #8888;color:inherit;background:transparent';
    node.onclick = handler;
    return node;
  }

  async function open() {
    const thread = getActiveThreadId();
    if (!thread) return;
    const url = base + '/api/collaboration?thread=' + encodeURIComponent(thread);
    const status = document.createElement('p');
    const close = button('关闭', () => dialog.close());
    dialog.replaceChildren(close, status);
    if (!dialog.open) dialog.showModal();
    status.textContent = '读取分工中…';
    try {
      const response = await fetch(url, { cache: 'no-store' });
      const { plans, nonce, error } = await response.json();
      if (!response.ok) throw new Error(error || '读取失败');
      if (thread !== getActiveThreadId()) return dialog.close();
      status.textContent = plans.length ? '授权仅限所列会话创建或编辑指定文件。' : '本群没有待批准或执行中的任务。';
      for (const plan of plans) {
        const section = document.createElement('section');
        const description = document.createElement('p');
        description.style.whiteSpace = 'pre-wrap';
        const lines = [plan.task, plan.root, '到期时间 ' + new Date(plan.expires).toLocaleString()];
        for (const [name, writer] of Object.entries(plan.writers)) {
          lines.push(name + ' · ' + writer.session, ...writer.files.map(file => '    ' + file));
        }
        description.textContent = lines.join('\n');
        section.append(description);
        const submit = async action => {
          if (thread !== getActiveThreadId()) return dialog.close();
          section.querySelectorAll('button').forEach(node => { node.disabled = true; });
          try {
            const result = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: plan.id, nonce, action }),
            });
            const body = await result.json();
            if (!result.ok || !body.ok) throw new Error(body.error || '请求失败');
            await open();
          } catch (failure) {
            status.textContent = failure.message + '，请关闭并重新查看。';
          }
        };
        if (!plan.active) section.append(button('批准本次分工', () => submit('approve')));
        section.append(button(plan.active ? '撤销授权' : '拒绝', () => submit('revoke')));
        dialog.append(section);
      }
    } catch (failure) {
      status.textContent = '无法读取协作授权，' + failure.message;
    }
  }

  function attach() {
    const bar = document.getElementById('acb-desktop-quickbar');
    if (!bar || bar.querySelector('[data-approvals]')) return;
    const trigger = button('协作授权', open);
    trigger.dataset.approvals = 'true';
    bar.append(trigger);
  }
  new MutationObserver(attach).observe(document.body, { childList: true, subtree: true });
  attach();
}
