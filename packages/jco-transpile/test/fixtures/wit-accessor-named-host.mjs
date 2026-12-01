export class Gauge {
    reading = 0;
}

export class Counter {
    static maxCount = 100;

    constructor(initial) {
        this.count = initial;
    }
}

// Named exports of a module namespace cannot be assigned from outside it.
export let value = 0;
export const readOnly = 'read only';

export function getValue() {
    return value;
}

export function setValue(next) {
    value = next;
}
