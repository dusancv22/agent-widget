import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

const root = document.getElementById('root');
if (root) {
  // The desktop shell exposes `window.agentWidget`. In a plain browser it is absent, and
  // the page lays itself out as a normal web page instead of a floating panel.
  document.documentElement.classList.toggle('in-desktop', Boolean(window.agentWidget));
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
