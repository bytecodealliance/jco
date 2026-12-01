export class Gauge {
    reading = 0;
}

export class Counter {
    static maxCount = 100;

    /** Create a counter with a writable instance property. */
    constructor(initial) {
        this.count = initial;
    }
}

export const settings = {
    Counter,
    value: 0,
    readOnly: 'read only',
};

/** Read the world-level property from the same store as the interface. */
export function getValue() {
    return settings.value;
}

/** Update the world-level property. */
export function setValue(value) {
    settings.value = value;
}

export default settings;
