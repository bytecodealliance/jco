import { properties, $getGuestValue, $setGuestValue } from './accessors.js';

const counter: properties.Counter = new properties.Counter(1);
counter.count = properties.value;
properties.Counter.maxCount = counter.count;
properties.value = $getGuestValue();
$setGuestValue(properties.value);

// @ts-expect-error A getter-only property rejects assignment.
properties.readOnly = 'attempted write';
// @ts-expect-error The property accepts numbers.
counter.count = 'three';
