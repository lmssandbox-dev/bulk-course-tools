'use strict';

// Runs the job part of a tool without the engine or a database. Arguments a test leaves out do nothing.
const nothing = async () => {};
const context = ({ save = nothing, check = nothing, renew = nothing, isCancelled = async () => false, saveProgress = nothing } = {}) => ({ save, check, renew, isCancelled, saveProgress });

// plan(job, save, check, saveProgress), execute(job, save, renew, isCancelled), activate(job, save, renew)
function direct(jobs) {
  return new Proxy(jobs, {
    get(target, key) {
      if (key === 'plan') return (job, save, check, saveProgress) => target.plan(job, context({ save, check, saveProgress }));
      if (key === 'execute') return (job, save, renew, isCancelled) => target.execute(job, context({ save, renew, isCancelled }));
      if (key === 'activate') return (job, save, renew) => target.activate(job, context({ save, renew }));
      return target[key];
    },
  });
}

module.exports = { direct };
