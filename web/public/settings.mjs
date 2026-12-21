import { $, notice } from './ui.mjs';

const defaults = { volume: 0.7, sound: true, scale: 1, speed: 1 };
function validSettings(v) { return v && typeof v.sound === 'boolean' && Number.isFinite(v.volume) && v.volume >= 0 && v.volume <= 1 && Number.isFinite(v.scale) && v.scale >= .75 && v.scale <= 1.5 && [.5, 1, 2, 4].includes(v.speed); }
export let settings = { ...defaults }, settingsError = false;
try { const stored = localStorage.getItem('sgl-settings-v1'); if (stored) { const v = JSON.parse(stored); if (!validSettings(v)) throw new Error(); settings = v; } } catch { settingsError = true; }

let audio;
export function beep(frequency) {
  if (!settings.sound || !settings.volume) return;
  try {
    audio ??= new AudioContext(); audio.resume();
    const oscillator = audio.createOscillator(), gain = audio.createGain();
    oscillator.type = 'sine'; oscillator.frequency.value = frequency; gain.gain.setValueAtTime(settings.volume * .07, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(.001, audio.currentTime + .17); oscillator.connect(gain); gain.connect(audio.destination);
    oscillator.start(); oscillator.stop(audio.currentTime + .18);
  } catch { /* Visual result remains available on browsers without audio. */ }
}
export function applySettings() { document.documentElement.style.setProperty('--ui-scale', settings.scale); $('#animation-speed').value = settings.speed; }
let settingsBefore, settingsSaved = false;
function fillSettings() {
  $('#volume-input').value = settings.volume; $('#sound-input').checked = settings.sound; $('#scale-input').value = settings.scale; $('#speed-input').value = settings.speed;
  $('#volume-output').textContent = `${Math.round(settings.volume * 100)}%`; $('#scale-output').textContent = `${Math.round(settings.scale * 100)}%`;
}
export function openSettings() { settingsBefore = { ...settings }; settingsSaved = false; fillSettings(); $('#settings-dialog').showModal(); }
$('#settings-form').addEventListener('input', () => {
  settings = { volume: Number($('#volume-input').value), sound: $('#sound-input').checked, scale: Number($('#scale-input').value), speed: Number($('#speed-input').value) };
  applySettings(); $('#volume-output').textContent = `${Math.round(settings.volume * 100)}%`; $('#scale-output').textContent = `${Math.round(settings.scale * 100)}%`;
});
$('#settings-form').addEventListener('submit', e => {
  e.preventDefault();
  try { if (!validSettings(settings)) throw new Error('设置无效。'); localStorage.setItem('sgl-settings-v1', JSON.stringify(settings)); settingsSaved = true; $('#settings-dialog').close(); notice('偏好设置已保存到当前浏览器。', 'success'); }
  catch { notice('无法保存设置，保留原设置。请检查浏览器存储权限。', 'error'); }
});
$('#settings-dialog').addEventListener('close', () => { if (!settingsSaved && settingsBefore) settings = settingsBefore; applySettings(); });
export function restoreSettings() {
  settings = { ...defaults };
  fillSettings();
  applySettings();
}

$('#animation-speed').addEventListener('change', event => {
  settings.speed = Number(event.target.value);
});
