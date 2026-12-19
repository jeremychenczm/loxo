import { describe, expect, it } from 'vitest';
import {
  crewProblem,
  defaultChoice,
  rosterOf,
  titleFromRequest,
  usesSavedCrew,
  withLead,
  withSavedCrew,
  type CrewChoice,
} from './new-task';

describe('titleFromRequest', () => {
  it('takes the first sentence without its period', () => {
    expect(
      titleFromRequest('Add dark mode to the recipe app. Follow the system setting, and let people switch it in Settings.')
    ).toBe('Add dark mode to the recipe app');
  });

  it('keeps a question mark and a short line as written', () => {
    expect(titleFromRequest('Why is the recipe list slow?')).toBe('Why is the recipe list slow?');
    expect(titleFromRequest('Fix the login button')).toBe('Fix the login button');
  });

  it('reads only the first non-empty line, without list or heading markers', () => {
    expect(titleFromRequest('\n\n  ## Speed up search\nIt takes four seconds.')).toBe('Speed up search');
    expect(titleFromRequest('- Rename the settings page\n- and its route')).toBe('Rename the settings page');
  });

  it('does not end the sentence at an early abbreviation or a version number', () => {
    expect(titleFromRequest('Use e.g. the system font everywhere. Then check the menus.')).toBe(
      'Use e.g. the system font everywhere'
    );
    expect(titleFromRequest('Upgrade to v2.1 of the parser')).toBe('Upgrade to v2.1 of the parser');
  });

  it('cuts a long sentence at a word and marks the cut', () => {
    const title = titleFromRequest(
      'Make the recipe importer accept links from every site we support and keep the original photo and the author credit'
    );
    expect(title).toBe('Make the recipe importer accept links from every site we support and keep the…');
    expect(title.length).toBeLessThanOrEqual(81);
  });

  it('is empty for blank text', () => {
    expect(titleFromRequest('  \n ')).toBe('');
  });
});

describe('defaultChoice', () => {
  it('has the first agent lead and the next one join when nothing was saved', () => {
    expect(defaultChoice(['a', 'b', 'c'], null)).toEqual({ planFirst: true, leadAgentId: 'a', crewAgentIds: ['b'] });
  });

  it('restores the last choice, dropping agents that are gone', () => {
    expect(defaultChoice(['a', 'b', 'c'], { planFirst: false, leadAgentId: 'c', crewAgentIds: ['gone', 'a'] })).toEqual({
      planFirst: false,
      leadAgentId: 'c',
      crewAgentIds: ['a'],
    });
  });

  it('falls back when the saved lead is gone', () => {
    expect(defaultChoice(['a', 'b'], { leadAgentId: 'gone', crewAgentIds: ['b'] })).toEqual({
      planFirst: true,
      leadAgentId: 'a',
      crewAgentIds: ['b'],
    });
  });

  it('has nobody to choose without agents', () => {
    expect(defaultChoice([], null)).toEqual({ planFirst: true, leadAgentId: null, crewAgentIds: [] });
  });
});

describe('withLead', () => {
  const choice: CrewChoice = { planFirst: true, leadAgentId: 'a', crewAgentIds: ['b', 'c'] };

  it('trades places when a crew member becomes the lead', () => {
    expect(withLead(choice, 'b')).toEqual({ planFirst: true, leadAgentId: 'b', crewAgentIds: ['c', 'a'] });
  });

  it('leaves the crew alone when the new lead was not in it', () => {
    expect(withLead(choice, 'd')).toEqual({ planFirst: true, leadAgentId: 'd', crewAgentIds: ['b', 'c'] });
  });
});

describe('withSavedCrew', () => {
  it('keeps the lead and brings in the rest of the saved crew', () => {
    expect(withSavedCrew({ planFirst: true, leadAgentId: 'a', crewAgentIds: ['b'] }, ['a', 'c', 'd'])).toEqual({
      planFirst: true,
      leadAgentId: 'a',
      crewAgentIds: ['c', 'd'],
    });
  });
});

describe('usesSavedCrew', () => {
  it('matches a saved crew whether or not it lists the lead', () => {
    const choice: CrewChoice = { planFirst: true, leadAgentId: 'a', crewAgentIds: ['c', 'b'] };
    expect(usesSavedCrew(choice, ['b', 'c'])).toBe(true);
    expect(usesSavedCrew(choice, ['a', 'b', 'c'])).toBe(true);
  });

  it('does not match a crew with someone missing or added', () => {
    const choice: CrewChoice = { planFirst: true, leadAgentId: 'a', crewAgentIds: ['b', 'c'] };
    expect(usesSavedCrew(choice, ['b'])).toBe(false);
    expect(usesSavedCrew(choice, ['b', 'c', 'd'])).toBe(false);
  });
});

describe('rosterOf', () => {
  it('sends the lead and the crew for a team plan', () => {
    expect(rosterOf({ planFirst: true, leadAgentId: 'a', crewAgentIds: ['b', 'c'] })).toEqual({
      playbook: 'build',
      leadAgentId: 'a',
      memberAgentIds: ['a', 'b', 'c'],
    });
  });

  it('sends the lead alone for solo work, whatever the crew was', () => {
    expect(rosterOf({ planFirst: false, leadAgentId: 'a', crewAgentIds: ['b'] })).toEqual({
      playbook: 'solo',
      leadAgentId: 'a',
      memberAgentIds: ['a'],
    });
  });
});

describe('crewProblem', () => {
  it('names what is missing, matching the server rules for each playbook', () => {
    expect(crewProblem({ planFirst: true, leadAgentId: null, crewAgentIds: [] }, 0)).toBe('Create an agent first');
    expect(crewProblem({ planFirst: true, leadAgentId: null, crewAgentIds: [] }, 2)).toBe('Choose a lead');
    expect(crewProblem({ planFirst: true, leadAgentId: 'a', crewAgentIds: [] }, 1)).toBe(
      'Planning as a team needs a second agent'
    );
    expect(crewProblem({ planFirst: true, leadAgentId: 'a', crewAgentIds: [] }, 3)).toBe('Add an agent to the crew');
  });

  it('is satisfied by a lead alone for solo work, and a lead plus one for a team', () => {
    expect(crewProblem({ planFirst: false, leadAgentId: 'a', crewAgentIds: [] }, 1)).toBeNull();
    expect(crewProblem({ planFirst: true, leadAgentId: 'a', crewAgentIds: ['b'] }, 2)).toBeNull();
  });
});
