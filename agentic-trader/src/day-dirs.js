/*
 * The day agent's directories, made when one of its commands first writes. Loads nothing that trades: the schedule gate uses it.
 */

const fs = require('fs');

/**
 * @description Creates the directories that are missing, mode 755 whatever the umask (launchd opens its log files in one of them).
 * @param {{stateDir: string, logDir: string, reportDir?: string}} dirs Directories; an agent's profile has them.
 */
function ensureDirs({stateDir, logDir, reportDir}) {
  for(const dir of [stateDir, logDir, reportDir].filter(Boolean)) {
    if(!fs.existsSync(dir)) {
      fs.mkdirSync(dir, {recursive: true});
      fs.chmodSync(dir, 0o755);
    }
  }
}

module.exports = {ensureDirs};
