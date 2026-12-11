import type { Simulator } from './core/simulator';
import type { Category, PlannedSimulator } from './core/types';
import { RfidHandheldSimulator } from './rfid/rfid-handheld';
import { RfidReaderSimulator } from './rfid/rfid-reader';
import { NutrunnerSimulator } from './nutrunner/nutrunner';
import { IotNodeSimulator } from './iot-node/iot-node';
import { CameraSimulator } from './camera/camera';
import { AmrSimulator } from './amr/amr';
import { McPlcSimulator } from './plc/mc-plc';

export type AnySimulator = Simulator<any>;

/**
 * The one place the platform learns about devices.
 *
 * Instances are module-level singletons so a simulation keeps running while the
 * user browses elsewhere. Adding a device = one class + one line here.
 *
 * The Remote I/O (Modbus) in digital-io/ is kept but not listed: the site shows
 * the IoT Node instead. Its engine check and bridge still run.
 */
export const simulators: AnySimulator[] = [
  new RfidHandheldSimulator(),
  new RfidReaderSimulator(),
  new NutrunnerSimulator(),
  new IotNodeSimulator(),
  new CameraSimulator(),
  new AmrSimulator(),
  new McPlcSimulator(),
];

export function getSimulator(id: string | undefined): AnySimulator | undefined {
  return simulators.find((s) => s.meta.id === id);
}

export const CATEGORIES: Category[] = [
  'Identification',
  'Industrial Tools',
  'Vision',
  'Factory Devices',
  'Communication',
];

/** Declared in the catalog, not implemented yet. Shown as locked cards. */
export const plannedSimulators: PlannedSimulator[] = [
  { id: 'rest-device', name: 'REST API Device', category: 'Communication', icon: 'braces', tagline: 'Generic device exposed over HTTP.' },
  { id: 'tcp-device', name: 'TCP Device', category: 'Communication', icon: 'plug', tagline: 'Raw socket framing and keep-alive.' },
];

export function categoryCounts(category: Category) {
  return {
    live: simulators.filter((s) => s.meta.category === category).length,
    planned: plannedSimulators.filter((s) => s.category === category).length,
  };
}
