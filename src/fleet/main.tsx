import {createRoot} from 'react-dom/client';
import {registerServiceWorker} from '../lib/pwa';
import {FleetPage} from './FleetPage';
import './fleet.css';

registerServiceWorker();
createRoot(document.getElementById('root')!).render(<FleetPage />);
