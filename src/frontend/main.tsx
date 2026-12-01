import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './village-fonts.css';
import './styles.css';
import './mobile-village.css';
import './main-task.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
