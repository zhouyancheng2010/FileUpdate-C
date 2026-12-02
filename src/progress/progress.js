'use strict';

const $ = (selector) => document.querySelector(selector);
let lastPercent = 0;

function formatBytes(value) {
  let size = Number(value) || 0;
  if (size <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 100 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

function render(data) {
  if (!data) return;
  const state = data.state || 'running';
  $('#stateText').textContent = data.statusText || (state === 'completed' ? '处理完成' : state === 'error' ? '处理失败' : '正在处理');
  $('#pathText').textContent = data.path || '';
  $('#pathText').title = data.path || '';
  const percent = Math.max(0, Math.min(100, Number(data.percent) || 0));
  lastPercent = percent;
  const fill = $('#barFill');
  fill.style.width = `${percent}%`;
  fill.classList.toggle('indeterminate', Boolean(data.scanning) && percent <= 0);
  $('#percentText').textContent = `${percent.toFixed(0)}%`;
  $('#percentText').className = state === 'completed' ? 'done' : state === 'error' ? 'error' : '';
  $('#fileText').textContent = `${data.completed || 0} / ${data.total || 0} 个文件`;
  $('#speedText').textContent = `${formatBytes(data.speed)}/s`;
  $('#accent').className = `accent ${state === 'completed' ? 'done' : state === 'error' ? 'error' : ''}`;
  const terminal = state === 'completed' || state === 'error';
  const cancel = $('#btnCancel');
  cancel.title = terminal ? '关闭' : '取消任务';
  cancel.dataset.state = state;
  $('#btnCancelTask').disabled = terminal;
  $('#btnCloseProgress').disabled = false;
}

function cancelTask() {
  const state = $('#btnCancel').dataset.state;
  if (state === 'completed' || state === 'error') window.progressApi.close();
  else window.progressApi.cancel();
}

$('#btnCancel').addEventListener('click', cancelTask);
$('#btnCancelTask').addEventListener('click', cancelTask);
$('#btnCloseProgress').addEventListener('click', () => window.progressApi.close());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.progressApi.close();
});
$('#card').addEventListener('dblclick', () => window.progressApi.openMain());

window.progressApi.onUpdate(render);
