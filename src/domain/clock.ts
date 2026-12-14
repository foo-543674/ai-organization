/** Tells the current time. Time is a real-world concept, so its port lives in the domain. */
export interface Clock {
  now(): Date;
}
