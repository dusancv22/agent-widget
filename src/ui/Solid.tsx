import type { ReactElement } from 'react';
import type { SessionStatus } from '../shared/types';
import type { Look, Shape } from './appearance';

/*
 * The widget's characters: the basic solids of a 3D modelling program, each with a face.
 * Which solid and which colour a chat gets is decided in appearance.ts: the colour stands
 * for the project, and the shape tells the chats apart.
 *
 * Every shape must read at 24 px (the collapsed strip), and no edge of its light face may
 * run through an eye: keep the eyes on the plain body colour.
 */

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
    // A sliver down the left side that ends on the front of the base, clear of the eyes.
    light: <path d="M20 5 7 33a13 5 0 0 0 3 3.2z" />,
    eyes: [16.5, 24.5, 29],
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
  pyramid: {
    // Square base seen from the front left: a narrow lit face and a wide front face.
    body: <path d="M19 5 5 31l8 6 22-4z M19 5 13 37" />,
    light: <path d="M19 5 5 31l8 6z" />,
    eyes: [20, 27, 29],
  },
  torus: {
    // The hole is cut out, so the panel shows through it.
    body: <path fillRule="evenodd" d="M4 26a16 12 0 1 0 32 0a16 12 0 1 0-32 0z M13.5 23a6.5 3.5 0 1 0 13 0a6.5 3.5 0 1 0-13 0z" />,
    light: <path d="M7.2 21.5a14 9.5 0 0 1 11.3-6.9 15 11 0 0 0-8.6 8.4z" />,
    eyes: [15, 25, 31.5],
  },
  capsule: {
    body: <path d="M11 15a9 9 0 0 1 18 0v15a9 9 0 0 1-18 0z" />,
    light: <path d="M13.6 14.5a6.5 6.5 0 0 1 5-6 7.5 7.5 0 0 0-2.6 6v5.5h-2.4z" />,
    eyes: [16, 24, 24],
  },
  dome: {
    body: <path d="M4 34a16 16 0 0 1 32 0a16 4.5 0 0 1-32 0z" />,
    light: <path d="M8 28a13 13 0 0 1 10-9.6 14.5 14.5 0 0 0-7.4 10.4z" />,
    eyes: [15, 25, 29],
  },
  gem: {
    // An octahedron: the open sub-paths draw the girdle and the front edge of the crown.
    body: <path d="M20 4 34 20 20 38 6 20z M6 20l13 2.5 15-2.5 M20 4l-1 18.5" />,
    light: <path d="M20 4 6 20l13 2.5z" />,
    eyes: [15, 24, 27.5],
  },
  wedge: {
    // A ramp: triangular front, the slope on top is the lit face.
    body: <path d="M5 37h24V13z M29 37l6-7V6l-6 7z" />,
    light: <path d="M5 37 29 13l6-7-24 24z" />,
    eyes: [18, 25, 30.5],
  },
  frustum: {
    // A truncated cone.
    body: <path d="M13 11 7 33a13 5 0 0 0 26 0L27 11z" />,
    light: <ellipse cx="20" cy="11" rx="7" ry="3.2" />,
    eyes: [15, 25, 27],
  },
};

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export interface SolidProps {
  /** Shape and body colour, from `useAppearance`. */
  look: Look;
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
export function Solid({ look, status, yourTurn = false, size }: SolidProps): ReactElement {
  const { shape, colour } = look;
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
