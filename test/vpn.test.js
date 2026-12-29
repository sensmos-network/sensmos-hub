'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const { Vpn } = require('../src/vpn');
const { homeLan, Linux, firewall } = require('../src/vpn_linux');

const device = 'ab'.repeat(32), owner = '0x' + 'a1'.repeat(20);
const lan = '192.168.3.0/24', key = crypto.randomBytes(32).toString('base64');
const peer = { id: 7, slot: 2, public_key: crypto.randomBytes(32).toString('base64'), full_tunnel: false,
    signed_at: '1798500000', relay_hash: '9'.repeat(64), signature: 'signed' };
const text = ['sensmos','vpn-grant',device,key,lan,peer.public_key,'split',peer.relay_hash,peer.signed_at].join(':');

test('personal_sign uses UTF-8 byte length, uncompressed key and Ethereum recovery byte', () => {
    const vpn = new Vpn({}, {});
    const sig = '0x7423902c5c1a95db641c60b71cf8caf2b377ab94a5cc997fd818661761ce1acd06ef6cd7fd4719ae7e2b9533f716862a1b53d7a547e17f0e5a8263ad64d4f5eb1c';
    const address = '0x8bd4fba74876f87f31a0c528bf33fd94c92bb343';
    assert.equal(vpn.recover('VPN / dom 🏠', sig), address);
    assert.equal(vpn.recover('VPN / dom 🏠', sig.slice(0,-2)+'01'), address);
    assert.equal(vpn.recover('VPN / dom 🏠', sig.slice(0,-2)+'02'), null);
    assert.notEqual(vpn.recover('VPN', sig), address);
});

test('noble verifies an ethers personal_sign grant for the local owner only', async t => {
    try { require.resolve('ethers'); }
    catch { return t.skip('comparison requires ethers from the backend NODE_PATH'); }
    const { Wallet } = require('ethers');
    const signer = Wallet.createRandom();
    const hub = { cfg: {owner: signer.address, vpnLan: lan}, id: {id:device} };
    const vpn = new Vpn(hub, {});
    vpn.key = key;
    const grant = {...peer,signature:await signer.signMessage(text)};
    assert.equal(vpn.authorized(grant),true);
    assert.equal(vpn.authorized({...grant,full_tunnel:true}),false);
    assert.equal(vpn.authorized({...grant,signature:'0x'+'00'.repeat(65)}),false);
    assert.equal(vpn.authorized({...grant,signature:await Wallet.createRandom().signMessage(text)}),false);
    hub.cfg.owner=owner;
    assert.equal(vpn.authorized(grant),false);
});

test('userspace process starts behind the firewall, uses a private file and stops on disconnect', async () => {
    const calls = [], child = new EventEmitter();
    child.kill = signal => { child.signalCode=signal; };
    const mock = {
        'node:os': { networkInterfaces:()=>({eth0:[{family:'IPv4',address:'192.168.3.22',cidr:'192.168.3.22/24'}]}) },
        'node:fs': {
            existsSync:f=>!f.endsWith('vpn-private'),readFileSync:()=> '1\n',
            writeFileSync(f,data,opts){assert.equal(opts.mode,0o600);assert.equal(opts.flag,'wx');assert.equal(data,'fixture\n');},
            chmodSync(f,mode){assert.equal(mode,0o600);},
        },
        'node:child_process': {
            spawn(bin,args,opts){calls.push([bin,...args]);assert.equal(opts.stdio,'ignore');return child;},
            spawnSync(bin,args,opts){
                calls.push([bin,...args]);
                if(bin==='nft') assert.ok(opts.input.includes('smvpn'));
                return {status:0,stdout:args[0]==='genkey'?'fixture':key};
            },
        },
    };
    const module = {exports:{}};
    vm.runInNewContext(fs.readFileSync(require.resolve('../src/vpn_linux'),'utf8'),{
        module,require:n=>mock[n]||require(n),process:{platform:'linux'},setTimeout,
    });
    const linux = new module.exports.Linux({vpnLan:lan,vpnPort:51820,vpnExternalPort:0,data:'data'});
    assert.equal(await linux.start(()=>{}),key);
    assert.deepEqual(calls[1],['nft','-f','-']);
    assert.deepEqual(calls[2],['wireguard-go','-f','smvpn0']);
    assert.ok(calls[3].includes('private-key'));
    assert.ok(!JSON.stringify(calls).includes('fixture'));
    assert.ok(calls.some(args=>args[0]==='ip'&&args.includes('10.219.19.1/24')));
    linux.stop();
    assert.equal(child.signalCode,'SIGTERM');
});

async function fake(t) {
    t.mock.timers.enable({ apis: ['setTimeout','setInterval','Date'] });
    const commands = [], sent = [], frames = [];
    const cfg = { owner, vpnLan: lan, vpnPort: 51820, vpnExternalPort: 51820 };
    const driver = new Linux(cfg,(bin,args,input) => { commands.push({bin,args,input}); return ''; });
    driver.start = async () => key;
    driver.stats = () => [];
    const hub = { cfg, id: {id:device}, log(){}, send: m => sent.push(m), ws:{bufferedAmount:0}, sendTun:(...a)=>frames.push(a) };
    const vpn = new Vpn(hub,driver,(msg,sig) => msg===text && sig==='signed' ? owner : null,Date.now);
    await vpn.start();
    t.after(()=>vpn.stop());
    const apply = (peers=[peer]) => vpn.apply({nonce:sent.at(-1).vpn.nonce,peers});
    return {vpn,commands,sent,apply,frames,driver};
}

test('VPN LAN must match a local private interface, never the default route or VPN itself', () => {
    const interfaces = { eth0:[{family:'IPv4',address:'192.168.3.22',cidr:'192.168.3.22/24'}] };
    assert.equal(homeLan(lan,interfaces),true);
    for(const cidr of ['0.0.0.0/0','192.168.2.0/24','192.168.3.1/24','192.168.0.0/16','8.8.8.0/24',
        '192.168.3.0/24\naccept','10.219.19.0/24','127.0.0.0/8']) assert.equal(homeLan(cidr,interfaces),false);
});

test('missing signature, other Hub, changed scope and unknown replies cannot install a peer', async t => {
    const {vpn,apply,commands} = await fake(t);
    vpn.apply({nonce:'wrong',peers:[peer]});
    assert.equal(commands.length,0);
    apply([{...peer,signature:null},{...peer,signature:'wrong'},{...peer,full_tunnel:true},
        {...peer,relay_hash:'-'},{...peer,public_key:key},{...peer,slot:'3;cmd'}]);
    assert.equal(vpn.peers.size,0);
    assert.ok(!commands.some(c=>c.bin==='wg'));
    t.mock.timers.tick(2000);
    vpn.hub.id.id='cd'.repeat(32);
    apply();
    assert.equal(vpn.peers.size,0);
});

test('split tunnel enforces the LAN on the Hub even with altered client AllowedIPs', async t => {
    const {apply,commands} = await fake(t);
    apply();
    const [wg, nft] = commands;
    assert.deepEqual(wg.args,['set','smvpn0','peer',peer.public_key,'allowed-ips','10.219.19.2/32']);
    assert.match(nft.input,/add element inet smvpn home \{ 10.219.19.2 \}/);
    assert.doesNotMatch(nft.input,/add element inet smvpn full/);
    const rules=firewall(lan);
    assert.match(rules,/timeout 5s/);
    assert.match(rules,/ip saddr @home ip daddr 192\.168\.3\.0\/24 accept\s+iifname "smvpn0" ip saddr @full accept\s+iifname "smvpn0" ip6 saddr @full6 accept\s+iifname "smvpn0" drop/);
    const linux = new Linux({},(bin,args,input)=>{
        if(bin==='wg') assert.equal(args.at(-1),'10.219.19.2/32,fd19:519:19::2/128');
        if(bin==='nft') {
            assert.match(input,/add element inet smvpn full \{ 10.219.19.2 \}/);
            assert.match(input,/add element inet smvpn full6 \{ fd19:519:19::2 \}/);
        }
    });
    linux.ipv6=true;
    linux.update(new Map(),new Map([[peer.id,{...peer,full_tunnel:true}]]));
});

test('push removes WG peer immediately and invalidates a delayed snapshot', async t => {
    const {vpn,apply,commands} = await fake(t);
    apply();
    t.mock.timers.tick(2000);
    vpn.revoke(peer.id);
    apply();
    assert.equal(vpn.peers.size,0);
    assert.deepEqual(commands.at(-2).args,['set','smvpn0','peer',peer.public_key,'remove']);
    assert.doesNotMatch(commands.at(-1).input,/add element/);
});

test('slot reuse clears previous full access before the next peer is installed', () => {
    const calls=[];
    const linux=new Linux({},(bin,args,input)=>calls.push({bin,args,input}));
    linux.update(new Map([[6,{...peer,id:6,public_key:key,full_tunnel:true}]]),new Map([[7,peer]]));
    assert.deepEqual(calls.map(c=>c.bin),['nft','wg','nft']);
    assert.doesNotMatch(calls[0].input,/add element/);
    assert.doesNotMatch(calls[2].input,/add element inet smvpn full/);
});

test('missed push: polling removes peer in two seconds, even a lost control channel fails closed under 10s', async t => {
    const {vpn,apply,sent,commands} = await fake(t);
    apply();
    t.mock.timers.tick(2000);
    apply([]);
    assert.equal(vpn.peers.size,0);
    t.mock.timers.tick(2000);
    apply();
    assert.equal(vpn.peers.size,1);
    t.mock.timers.tick(5001);
    assert.ok(sent.length>=4);
    assert.equal(vpn.peers.size,0);
    assert.equal(commands.at(-2).args.at(-1),'remove');
});

test('relay can only reach local WireGuard and live relay peers, metadata excludes payload and addresses', async t => {
    const {vpn,apply,frames,driver,sent} = await fake(t);
    const calls=[], sock=Object.assign(new EventEmitter(),{bind(){},close(){},send(...a){calls.push(a);}});
    t.mock.method(dgram,'createSocket',()=>sock);
    const raw=Buffer.alloc(64,7);
    raw.writeUInt32BE(peer.id);
    vpn.fromRelay(raw);
    assert.equal(calls.length,0);
    apply();
    vpn.fromRelay(raw);
    assert.deepEqual(calls,[[raw.subarray(4),51820,'127.0.0.1']]);
    sock.emit('message',raw,{address:'192.0.2.1',port:51820});
    assert.equal(frames.length,0);
    sock.emit('message',raw,{address:'127.0.0.1',port:51820});
    assert.equal(frames[0][0],0);
    assert.equal(frames[0][1].readUInt32BE(),peer.id);
    driver.stats=()=>[{key:peer.public_key,at:1,rx:512,tx:768}];
    t.mock.timers.tick(2000);
    assert.deepEqual(sent.at(-1).vpn.stats,[{id:7,start:1,last:2,rx:512,tx:768}]);
    vpn.revoke(peer.id);
    vpn.fromRelay(raw);
    assert.equal(calls.length,1);
});

test('UDP session IDs isolate local sockets and expire on idle or last relay revoke', async t => {
    const {vpn, apply, frames} = await fake(t);
    const sockets = [];
    t.mock.method(dgram, 'createSocket', () => {
        const sock = Object.assign(new EventEmitter(), {
            bind(port,addr){assert.deepEqual([port,addr],[0,'127.0.0.1']);},
            send(data,port,addr){assert.deepEqual([port,addr],[51820,'127.0.0.1']);},
            close(){this.closed=true;}
        });
        sockets.push(sock);
        return sock;
    });
    const init = Buffer.alloc(152), reply = Buffer.alloc(92);
    init.writeUInt32LE(1,4);
    reply.writeUInt32LE(2);
    init.writeUInt32BE(0x80000007);
    vpn.fromRelay(init);
    assert.equal(sockets.length,0);
    apply();
    vpn.fromRelay(init);
    vpn.fromRelay(init);
    init.writeUInt32BE(0xffffffff);
    vpn.fromRelay(init);
    assert.equal(sockets.length,2);
    sockets[1].emit('message',reply,{address:'127.0.0.1',port:51820});
    assert.equal(frames[0][1].readUInt32BE(),0xffffffff);
    assert.deepEqual(frames[0][1].subarray(4),reply);
    const confirm = Buffer.alloc(36);
    confirm.writeUInt32BE(0xffffffff);
    confirm.writeUInt32LE(4,4);
    assert.ok(!sockets[1].established);
    vpn.fromRelay(confirm);
    assert.ok(sockets[1].established);
    const expires = sockets[1].expires;
    for(let i=0;i<6;i++) { t.mock.timers.tick(2000); apply(); }
    sockets[1].emit('message',confirm.subarray(4),{address:'127.0.0.1',port:51820});
    assert.equal(sockets[1].expires, expires);
    assert.ok(sockets[0].closed);
    assert.equal(vpn.sockets.size,1);
    vpn.revoke(peer.id);
    assert.ok(sockets[1].closed);
    assert.equal(vpn.sockets.size,0);
});

test('revoking one relay peer drops UDP immediately, also on a missed push', async t => {
    const { vpn, apply } = await fake(t);
    const other = { ...peer, id: 8, slot: 3, public_key: crypto.randomBytes(32).toString('base64') };
    vpn.recover = () => owner;
    t.mock.method(dgram, 'createSocket', () => Object.assign(new EventEmitter(), {
        bind(){}, send(){}, close(){ this.closed = true; },
    }));
    const frame = Buffer.alloc(152);
    frame.writeUInt32BE(0x80000007);
    frame.writeUInt32LE(1, 4);
    for (const push of [true, false]) {
        apply([peer, other]);
        vpn.fromRelay(frame);
        const sock = vpn.sockets.get(0x80000007);
        if (push) vpn.revoke(peer.id);
        else { t.mock.timers.tick(2000); apply([other]); }
        assert.ok(sock.closed);
        assert.equal(vpn.sockets.size, 0);
        assert.ok(vpn.peers.has(other.id));
        t.mock.timers.tick(2000);
    }
});
