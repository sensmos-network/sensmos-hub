#!/bin/sh
# Home Assistant add-on: opcje z /data/options.json → zmienne środowiskowe hubu. Dane hubu też w /data.
set -e
opt() { node -e "const o=require('/data/options.json');process.stdout.write(String(o[process.argv[1]]??''))" "$1"; }
export HUB_OWNER="$(opt owner)"
export HUB_PIN="$(opt pin)"
export HUB_PORT="$(opt port)"
export HUB_LORA_KEY="$(opt lora_key)"
export HUB_LORAWAN_FORWARD="$(opt lorawan_forward)"
export HUB_LORAWAN_DEVADDR="$(opt lorawan_devaddr)"
export HUB_ESPHOME_LORA="$(opt esphome_lora)"
export HUB_MESHTASTIC_TRACK="$(opt meshtastic_track)"
export HUB_OUTDOOR="$(opt outdoor_sensors)"
export HUB_STREET_CLIMATE_ENABLED="$(opt street_climate_enabled)"
export HUB_BACKUP_ENABLED="$(opt backup_enabled)"
export HUB_LINK_PROOF_ENABLED="$(opt link_proof_enabled)"
export HUB_BACKUP_TIME="$(opt backup_time)"
export HUB_BACKUP_KEEP="$(opt backup_keep)"
export HUB_DATA=/data
export HUB_VPN_ENABLED="$(opt vpn_enabled)"
export HUB_VPN_LAN="$(opt vpn_lan)"
export HUB_VPN_PORT="$(opt vpn_port)"
export HUB_VPN_EXTERNAL_PORT="$(opt vpn_external_port)"
export HUB_GUARD_ENABLED="$(opt guard_enabled)"
export HUB_GUARD_DNS_ENABLED="$(opt guard_dns_enabled)"
export HUB_GUARD_DNS_BIND="$(opt guard_dns_bind)"
export HUB_GUARD_DNS_CLIENTS="$(opt guard_dns_clients)"
export HUB_GUARD_DNS_UPSTREAM="$(opt guard_dns_upstream)"
export HUB_GUARD_DNS_BLOCK="$(opt guard_dns_block)"
exec node /app/src/index.js
