// The tools, in the order of the home page. Each file holds the texts, the settings form and
// the table columns of one tool; the pages are the same for all of them.
import dates from './activity-dates.js';
import copy from './course-copy.js';
import creator from './course-creator.js';
import deployer from './course-deployer.js';
import offerings from './offering-creator.js';
import reoffer from './course-reoffer.js';
import updater from './offering-updater.js';

export const TOOLS = Object.fromEntries([offerings, creator, updater, dates, copy, deployer, reoffer].map(tool => [tool.id, tool]));
