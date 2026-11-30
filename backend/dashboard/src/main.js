import { createApp, nextTick } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import i18n from './i18n'
import 'bootstrap/dist/css/bootstrap.min.css'
import 'bootstrap-icons/font/bootstrap-icons.css'
import 'bootstrap/dist/js/bootstrap.bundle.min.js'
import './assets/styles/main.css'
import './assets/styles/command-shell.css'
import './assets/styles/neon-cards.css'
import { applyDashboardLocale, readDashboardLocale } from './utils/locale'

applyDashboardLocale(readDashboardLocale())

const app = createApp(App)
app.config.errorHandler = (err, _instance, info) => {
  // Log only — do not replace the whole admin shell on a single view crash
  // (Vue production code 1 = render function; see https://vuejs.org/error-reference/#runtime-1)
  console.error('Vue error:', err, info)
}
app.use(createPinia())
app.use(i18n)
app.use(router)
app.mount('#app')

function showBootFailure(reason) {
  const boot = document.getElementById('boot-fallback')
  const detail = document.getElementById('boot-error')
  if (detail && reason) detail.textContent = String(reason).slice(0, 1200)
  if (boot) boot.classList.add('show')
}

function hideBootFallback() {
  const boot = document.getElementById('boot-fallback')
  if (boot) boot.classList.remove('show')
}

// Vue Router resolves the first lazy-loaded route asynchronously. Hiding the
// fallback immediately after mount can leave a blank admin screen if that
// route chunk fails to load (for example after a deployment/cache mismatch).
router.isReady()
  .then(() => nextTick())
  .then(() => {
    const appRoot = document.getElementById('app')
    if (appRoot && appRoot.childElementCount > 0) hideBootFallback()
  })
  .catch((error) => {
    console.error('[JEHO dashboard] Initial route failed:', error)
    showBootFailure(error?.message || 'تعذر تحميل صفحة لوحة التحكم')
  })

window.addEventListener('unhandledrejection', (event) => {
  const reason = event?.reason
  const message = reason?.message || reason || 'تعذر تحميل أحد ملفات لوحة التحكم'
  console.error('[JEHO dashboard] Unhandled boot promise:', reason)
  const appRoot = document.getElementById('app')
  if (!appRoot || appRoot.childElementCount === 0) showBootFailure(message)
})
