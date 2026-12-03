export const REGIONS = [
  ['CO','COP','netflix-colombia'], ['BR','BRL','netflix-brazil'], ['AU','AUD','netflix-australia'],
  ['ZA','ZAR','netflix-south-africa'], ['MX','MXN','netflix-mexico'], ['PL','PLN','netflix-poland'],
  ['SA','SAR','netflix-saudi-arabia'], ['AE','AED','netflix-united-arab-emirates'],
  ['US','USD','netflix-usa'], ['CH','CHF','netflix-switzerland'], ['GB','GBP','netflix-united-kingdom'],
  ['FR','EUR','netflix-eu'], ['DE','EUR','netflix-eu'], ['ES','EUR','netflix-eu'],
  ['HK','HKD','netflix-hong-kong'], ['TR','TRY','netflix-turkey'], ['TH','THB',''],
] as const
export const WEEK = 7 * 86400000
export type RegionTuple=readonly [string,string,string]
export type Region = {billing_country:string,face_currency:string,face_amounts:string[],status:'available'|'sold_out'|'unsupported'|'unknown',updated_at:string|null,next_refresh_at:string|null,lowest_face_amount?:string,lowest_price?:string,source?:string,price_locked?:false,face_range?:{min:string,max:string,step:string}}
export const emptyRegion = ([country,currency,product]:RegionTuple):Region => ({
  billing_country:country,face_currency:currency,face_amounts:[],status:product?'unknown':'unsupported',updated_at:null,next_refresh_at:null
})
