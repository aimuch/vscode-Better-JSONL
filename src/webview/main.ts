import { App } from './app';
import { installTooltips } from './tooltip';

const root = document.getElementById('app') as HTMLElement;
new App(root);
installTooltips(root);
