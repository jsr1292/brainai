// Imported first in src/index.ts, so that lines logged while the other modules load are timed too.
import { installLogTime } from './logTime.js';

installLogTime();
