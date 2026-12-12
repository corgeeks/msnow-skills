import type { Config, SessionProfile } from '../shared/types.ts';

export interface Resolved {
  profiles: SessionProfile[];                        // matching, in config order
  skills: string[];                                  // de-duplicated, first occurrence wins
  extensions: string[];                              // de-duplicated
  append: { profile: string; path: string }[];       // in profile order, then file order
}

/** D-129: the profiles whose `match` fits a node run. A missing matcher matches anything; `project_key` null matches no `projects` list. */
export function resolveProfiles(config: Pick<Config, 'sessions'>, at: { node: string; type: string; project_key: string | null }): Resolved {
  const hit = (list: string[] | undefined, v: string | null) => !list || (v !== null && list.includes(v));
  const profiles = config.sessions.filter((p) => hit(p.match.nodes, at.node) && hit(p.match.types, at.type) && hit(p.match.projects, at.project_key));
  return {
    profiles,
    skills: [...new Set(profiles.flatMap((p) => p.skills ?? []))],
    extensions: [...new Set(profiles.flatMap((p) => p.extensions ?? []))],
    append: profiles.flatMap((p) => (p.append ?? []).map((path) => ({ profile: p.name, path }))),
  };
}
