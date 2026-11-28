import { createRoot } from 'react-dom/client';
import App from './App';
import { useStore } from './store';

// Handy for debugging from the browser console: __arcadaStore.getState()
(window as unknown as { __arcadaStore: typeof useStore }).__arcadaStore = useStore;

createRoot(document.getElementById('root')!).render(<App />);
