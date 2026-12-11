// 网页荧光笔涂鸦 - Background Service Worker (零联网、零广告)

const CONTENT_FILES = [
  'shared/config.js',
  'shared/stroke-engine.js',
  'content.js'
];

function isInjectableUrl(url) {
  if (!url) return false;
  if (/^https?:\/\/chromewebstore\.google\.com/i.test(url)) return false;
  if (/^https?:\/\/chrome\.google\.com\/webstore/i.test(url)) return false;
  return /^(https?|file):\/\//i.test(url);
}

function setTabBadge(tabId, active) {
  if (!tabId) return;
  if (active) {
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#16a34a' }).catch(() => {});
    chrome.action.setBadgeText({ tabId, text: '开' }).catch(() => {});
    chrome.action.setTitle({ tabId, title: '网页荧光笔涂鸦（涂鸦模式已开启，点击退出并保留笔迹）' }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    chrome.action.setTitle({ tabId, title: '网页荧光笔涂鸦（点击开启涂鸦模式）' }).catch(() => {});
  }
}

function flashUnsupportedBadge(tabId, reason) {
  if (!tabId) return;
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#dc2626' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: '禁' }).catch(() => {});
  chrome.action.setTitle({
    tabId,
    title: reason || '浏览器内置页或受保护页面不支持涂鸦，请切换到普通网页使用'
  }).catch(() => {});
  setTimeout(() => {
    chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    chrome.action.setTitle({ tabId, title: '网页荧光笔涂鸦（点击开启涂鸦模式）' }).catch(() => {});
  }, 2600);
}

async function sendOrInjectAndToggle(tab) {
  if (!tab || !tab.id) return;

  if (!isInjectableUrl(tab.url)) {
    flashUnsupportedBadge(
      tab.id,
      '当前为浏览器内置页/新标签页/应用商店，Chrome 限制扩展无法在此页面涂鸦，请打开普通网页后再试'
    );
    return;
  }

  try {
    const resp = await chrome.tabs.sendMessage(tab.id, { type: 'WEB_DOODLE_TOGGLE' });
    if (resp && typeof resp.active === 'boolean') {
      setTabBadge(tab.id, resp.active);
    }
    return;
  } catch (_err) {
    // 扩展刚安装/重载时，已打开的标签页尚未注入新版 content script，动态注入一次
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: CONTENT_FILES
    });
    const resp = await chrome.tabs.sendMessage(tab.id, { type: 'WEB_DOODLE_TOGGLE' });
    if (resp && typeof resp.active === 'boolean') {
      setTabBadge(tab.id, resp.active);
    }
  } catch (_injectErr) {
    const isFile = /^file:\/\//i.test(tab.url || '');
    flashUnsupportedBadge(
      tab.id,
      isFile
        ? '本地 file:// 文件需在扩展详情页开启「允许访问文件网址」后才能涂鸦'
        : '该页面受浏览器安全策略限制，刷新网页后重试或切换到普通网页'
    );
  }
}

chrome.action.onClicked.addListener((tab) => {
  sendOrInjectAndToggle(tab);
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'toggle-doodle') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      sendOrInjectAndToggle(tab);
    }
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'WEB_DOODLE_STATE') {
    if (sender && sender.tab && sender.tab.id) {
      setTabBadge(sender.tab.id, Boolean(msg.active));
    }
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'WEB_DOODLE_OPEN_OPTIONS') {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'WEB_DOODLE_OPEN_CHROME_SHORTCUTS') {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    sendResponse({ ok: true });
    return;
  }
});
