import { Gestures } from './gestures';
import { Graph } from './graph';
import { buildPage } from './page';

new Gestures(new Graph(buildPage(document.body)));
