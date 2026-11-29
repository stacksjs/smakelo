export const courierVehicleTypes = ['bicycle', 'motor_vehicle'] as const

export type CourierVehicleType = typeof courierVehicleTypes[number]

export function isCourierVehicleType(value: unknown): value is CourierVehicleType {
  return value === 'bicycle' || value === 'motor_vehicle'
}
