import type { ReactElement } from 'react';
import type { Step, StepKind } from '../shared/types';

/** Line icons drawn on a 16-unit grid. They inherit the text colour. */
const PATHS = {
  open: 'M6.500 3.500H3.500v9h9V9.500M9 3.500h3.500V7M12.500 3.500 7.500 8.500',
  close: 'M4 4l8 8M12 4l-8 8',
  collapse: 'M4 10l4-4 4 4',
  expand: 'M4 6l4 4 4-4',
  back: 'M10 3.500 5.500 8l4.500 4.500',
  soundOn: 'M2.500 6.500v3h2.500l3.500 3v-9L5 6.500zM11 6a3 3 0 0 1 0 4M12.800 4.200a5.500 5.500 0 0 1 0 7.600',
  soundOff: 'M2.500 6.500v3h2.500l3.500 3v-9L5 6.500zM11 6.500l3 3M14 6.500l-3 3',
  terminal: 'M2.500 3.500h11v9h-11zM5 6.500 7 8l-2 1.500M8.500 10H11',
  edit: 'M3 13l.6-2.800L10.800 3l2.200 2.200-7.200 7.200zM9.500 4.300l2.200 2.200',
  read: 'M4 2.500h5.500L12 5v8.500H4zM9.500 2.500V5H12M6 8h4M6 10.500h4',
  search: 'M7 11.500a4.500 4.500 0 1 0 0-9 4.500 4.500 0 0 0 0 9zM10.300 10.300 13.500 13.500',
  web: 'M8 13.500a5.500 5.500 0 1 0 0-11 5.500 5.500 0 0 0 0 11zM2.500 8h11M8 2.500c-2 1.800-2 9.200 0 11M8 2.500c2 1.800 2 9.200 0 11',
  agent: 'M8 2.500v4M8 6.500 4 9.500v3M8 6.500l4 3v3M8 1.500a1 1 0 1 0 0 2 1 1 0 0 0 0-2z',
  mcp: 'M6 2.500v3M10 2.500v3M4.500 5.500h7v2.500a3.500 3.500 0 0 1-7 0zM8 11.500v2',
  question: 'M6 6a2 2 0 1 1 3 1.700c-.7.5-1 .9-1 1.800M8 12.200v.1',
  task: 'M3 4.500l1.200 1.200L6.500 3.500M3 10.500l1.200 1.200L6.500 9.500M8.500 5h4.500M8.500 11h4.500',
  message: 'M2.500 3.500h11v7h-6l-3 2.500v-2.500h-2z',
  other: 'M8 7.200a.8.8 0 1 0 0 1.600.8.8 0 0 0 0-1.600z',
  plus: 'M8 3.500v9M3.500 8h9',
  bell: 'M4.500 11V7.500a3.500 3.500 0 0 1 7 0V11l1 1.300h-9zM6.700 13.700a1.400 1.400 0 0 0 2.600 0',
  attach: 'M10.500 5.500 6.200 9.800a1.300 1.300 0 0 0 1.900 1.900l4.600-4.600a2.700 2.700 0 0 0-3.800-3.800L4.200 8a4.100 4.100 0 0 0 5.800 5.800l3-3',
  stop: 'M4.500 4.500h7v7h-7z',
  send: 'M2.800 8h9.400M8.700 4.300 12.400 8l-3.700 3.700',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 14 }: { name: IconName; size?: number }): ReactElement {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.400" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** Icon for a kind of step. */
export function StepIcon({ kind }: { kind: StepKind }): ReactElement {
  return <Icon name={kind} size={13} />;
}

/** Small mark showing whether a step is running, finished or failed. */
export function StepState({ status }: { status: Step['status'] }): ReactElement {
  if (status === 'running') {
    return (
      <svg className="state state--running" width="13" height="13" viewBox="0 0 16 16" aria-label="running">
        <circle cx="8" cy="8" r="5.500" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.800" />
        <path d="M8 2.500a5.500 5.500 0 0 1 5.500 5.500" fill="none" stroke="currentColor" strokeWidth="1.800" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === 'failed') {
    return (
      <svg className="state state--failed" width="13" height="13" viewBox="0 0 16 16" aria-label="failed">
        <path d="M4.500 4.500l7 7M11.500 4.500l-7 7" fill="none" stroke="currentColor" strokeWidth="1.800" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg className="state state--done" width="13" height="13" viewBox="0 0 16 16" aria-label="done">
      <path d="M3.500 8.500l3 3 6-6.500" fill="none" stroke="currentColor" strokeWidth="1.800" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
