/** Supply items a field unit reports (the database's ops_supply_items). */
export const SUPPLY_ITEMS = ['life_jackets', 'drinking_water_litres', 'food_packets', 'first_aid_kits', 'fuel_litres', 'stretchers'] as const
export type SupplyItem = (typeof SUPPLY_ITEMS)[number]
