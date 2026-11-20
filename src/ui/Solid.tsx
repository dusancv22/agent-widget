import type { ReactElement } from 'react';
import type { SessionStatus } from '../shared/types';
import { hash } from './format';

/**
 * The widget's characters: the basic solids of a 3D modelling program, each with a face.
 * Every session gets one shape and one colour, picked from its id so it never changes.
 */
const SHAPES = ['box', 'cylinder', 'cone', 'sphere', 'prism'] as const;
type Shape = (typeof SHAPES)[number];

/** Body colours. Marigold and mint are not in this list: they are reserved for status marks. */
const COLOURS = ['#FF8F7E', '#7CC4FF', '#C3A6FF', '#FF9EC7', '#E9D8A6', '#D5DEE8'];

const LINE = '#0B1B2E';
const WORKING = '#7CC4FF';
const SIGNAL = '#FFB627';
const DONE = '#86E3B5';

/** Path the working dot travels: a flat ellipse around the character's base, like a turntable. */
const ORBIT_PATH = 'M3 39a17 4 0 1 0 34 0a17 4 0 1 0 -34 0';

interface Geometry {
  /** Main body, filled with the session colour. */
  body: ReactElement;
  /** Lighter faces that give the shape its volume. */
  light: ReactElement;
  /** X of the left eye, X of the right eye, Y of both. */
  eyes: [number, number, number];
}

const GEOMETRY: Record<Shape, Geometry> = {
  box: {
    body: <path d="M7 15h22v22H7z M29 15l6-7v22l-6 7z" />,
    light: <path d="M7 15l6-7h22l-6 7z" />,
    eyes: [14, 22, 26],
  },
  cylinder: {
    body: <path d="M8 12v21a12 5 0 0 0 24 0V12z" />,
    light: <ellipse cx="20" cy="12" rx="12" ry="5" />,
    eyes: [15, 25, 26],
  },
  cone: {
    body: <path d="M20 5 7 33a13 5 0 0 0 26 0z" />,
    light: <path d="M20 5 7 33a13 5 0 0 1 9-4.6z" />,
    eyes: [16, 24, 28],
  },
  sphere: {
    body: <circle cx="20" cy="23" r="14.5" />,
    light: <path d="M9 18a12 12 0 0 1 12-8.5 13 13 0 0 0-9 9.5z" />,
    eyes: [15, 25, 24],
  },
  prism: {
    body: <path d="M5 13v19l6 5h18l6-5V13l-6 5H11z" />,
    light: <path d="M11 8h18l6 5-6 5H11l-6-5z" />,
    eyes: [16, 24, 27],
  },
};

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export interface SolidProps {
  /** Session id. Decides the shape and colour. */
  seed: string;
  status: SessionStatus;
  /** The agent has finished and the user has not looked at the result yet. */
  yourTurn?: boolean;
  size: number;
}

/**
 * Draws one character. Its eyes, its badge and its movement show the session's status:
 * - working: a dot circles its base, and it bobs
 * - blocked on the user: a marigold "!" badge, and it hops
 * - finished, not looked at yet: a mint tick badge, eyes open
 * - idle: eyes closed
 */
export function Solid({ seed, status, yourTurn = false, size }: SolidProps): ReactElement {
  const value = hash(seed);
  const shape = SHAPES[value % SHAPES.length] ?? 'box';
  const colour = COLOURS[Math.floor(value / SHAPES.length) % COLOURS.length] ?? '#7CC4FF';
  const { body, light, eyes } = GEOMETRY[shape];
  const [left, right, eyeY] = eyes;
  const blocked = status === 'needs_permission' || status === 'asking';
  const working = status === 'working';
  const resting = !working && !blocked && !yourTurn;

  return (
    <svg className={`solid solid--${status}`} width={size} height={(size * 44) / 40} viewBox="0 0 40 44" aria-hidden="true">
      <ellipse className="solid__shadow" cx="20" cy="40.5" rx="12" ry="2.2" />
      {working && (
        // Drawn before the figure, so the dot disappears behind the body on the far side.
        <g className="solid__orbit">
          <path d={ORBIT_PATH} fill="none" stroke={WORKING} strokeOpacity="0.4" strokeWidth="1" />
          <circle r="2.6" fill={WORKING} stroke={LINE} strokeWidth="0.8" cx={prefersReducedMotion() ? 20 : 0} cy={prefersReducedMotion() ? 43 : 0}>
            {!prefersReducedMotion() && <animateMotion dur="1.5s" repeatCount="indefinite" path={ORBIT_PATH} />}
          </circle>
        </g>
      )}
      <g className="solid__figure">
        <g fill={colour} stroke={LINE} strokeWidth="1.6" strokeLinejoin="round">
          {body}
        </g>
        <g fill="#ffffff" fillOpacity="0.38" stroke={LINE} strokeWidth="1.6" strokeLinejoin="round">
          {light}
        </g>
        {resting ? (
          <g className="solid__eyes" fill="none" stroke={LINE} strokeWidth="1.7" strokeLinecap="round">
            <path d={`M${left - 2.2} ${eyeY}q2.2 2 4.4 0`} />
            <path d={`M${right - 2.2} ${eyeY}q2.2 2 4.4 0`} />
          </g>
        ) : (
          <g className="solid__eyes" fill={LINE}>
            <circle cx={left} cy={eyeY} r={blocked ? 2.5 : 2} />
            <circle cx={right} cy={eyeY} r={blocked ? 2.5 : 2} />
          </g>
        )}
      </g>
      {blocked && (
        <g className="solid__flag">
          <circle cx="33" cy="8" r="6.5" fill={SIGNAL} stroke={LINE} strokeWidth="1.4" />
          <path d="M33 4.4v4.3" stroke={LINE} strokeWidth="1.9" strokeLinecap="round" />
          <circle cx="33" cy="11.3" r="1.1" fill={LINE} />
        </g>
      )}
      {yourTurn && !blocked && (
        <g className="solid__flag solid__flag--done">
          <circle cx="33" cy="8" r="6.5" fill={DONE} stroke={LINE} strokeWidth="1.4" />
          <path d="M29.9 8.2l2.2 2.3 4-4.6" fill="none" stroke={LINE} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </g>
      )}
    </svg>
  );
}
