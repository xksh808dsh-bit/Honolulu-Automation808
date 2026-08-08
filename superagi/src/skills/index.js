'use strict';
/**
 * Skill registry — the "build it all once" super-power layer.
 *
 * Each persona ships one skill pack that adds its own tools on top of the shared
 * core (fs, shell, git, memory, network, apps, workflows).
 *
 * A skill pack is:
 *   { name, persona, superPower, description, tools: [ { definition, run } ] }
 */

const bridge = require('./bridge');
const forge = require('./forge');
const relay = require('./relay');
const vanguard = require('./vanguard');
const harvest = require('./harvest');

const SKILLS = {
  superagi: bridge,
  cogpt: forge,
  hermes: relay,
  viktor: vanguard,
  openclaw: harvest,
};

function skillFor(persona) {
  return SKILLS[persona] || null;
}

function allSkills() {
  return Object.values(SKILLS);
}

module.exports = { SKILLS, skillFor, allSkills };
