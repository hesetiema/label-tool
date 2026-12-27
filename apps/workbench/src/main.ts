import { createApp } from 'vue'
import App from './App.vue'
import './styles/design-tokens.css'
import './styles.css'

if (typeof document !== 'undefined' && !document.documentElement.dataset.theme) {
  document.documentElement.dataset.theme = 'dark'
}

createApp(App).mount('#app')
