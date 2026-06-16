'use strict';
// =============================================================================
//  SIGNALS OF ARCHFIELD – Server  (Node.js, no Three.js dependency)
// =============================================================================
const express   = require('express');
const http      = require('http');
const WebSocket = require('ws');
const path      = require('path');

const PORT        = process.env.PORT || 3000;
const TICK_RATE   = 20;          // server ticks per second
const TICK_MS     = 1000 / TICK_RATE;
const SNAP_EVERY  = 1;           // broadcast every N ticks
const ROOM_MAX    = 4;
const MATCH_WAIT  = 8000;        // ms before solo-start

let uidCounter = 0;
const uid = () => `${++uidCounter}`;

// ── Minimal Vec3 (mirrors THREE.Vector3 interface used by game logic) ─────────
class Vec3 {
  constructor(x=0,y=0,z=0){this.x=x;this.y=y;this.z=z}
  set(x,y,z){this.x=x;this.y=y;this.z=z;return this}
  copy(v){this.x=v.x;this.y=v.y;this.z=v.z;return this}
  clone(){return new Vec3(this.x,this.y,this.z)}
  add(v){this.x+=v.x;this.y+=v.y;this.z+=v.z;return this}
  addScaledVector(v,s){this.x+=v.x*s;this.y+=v.y*s;this.z+=v.z*s;return this}
  sub(v){this.x-=v.x;this.y-=v.y;this.z-=v.z;return this}
  subVectors(a,b){this.x=a.x-b.x;this.y=a.y-b.y;this.z=a.z-b.z;return this}
  multiplyScalar(s){this.x*=s;this.y*=s;this.z*=s;return this}
  normalize(){const l=this.length()||1;this.x/=l;this.y/=l;this.z/=l;return this}
  length(){return Math.sqrt(this.x*this.x+this.y*this.y+this.z*this.z)}
  lengthSq(){return this.x*this.x+this.y*this.y+this.z*this.z}
  distanceTo(v){return Math.sqrt(this.distanceToSquared(v))}
  distanceToSquared(v){const dx=this.x-v.x,dy=this.y-v.y,dz=this.z-v.z;return dx*dx+dy*dy+dz*dz}
  lerpVectors(a,b,t){this.x=a.x+(b.x-a.x)*t;this.y=a.y+(b.y-a.y)*t;this.z=a.z+(b.z-a.z)*t;return this}
  dot(v){return this.x*v.x+this.y*v.y+this.z*v.z}
  clamp(mn,mx){this.x=Math.max(mn.x,Math.min(mx.x,this.x));this.y=Math.max(mn.y,Math.min(mx.y,this.y));this.z=Math.max(mn.z,Math.min(mx.z,this.z));return this}
  applyEuler(e){
    const cx=Math.cos(e.x),sx=Math.sin(e.x),cy=Math.cos(e.y),sy=Math.sin(e.y);
    const nx=cy*this.x+sy*this.z, ny=cx*this.y-sx*(cy*this.z-sy*this.x), nz=cx*(cy*this.z-sy*this.x)+sx*this.y;
    this.x=nx;this.y=ny;this.z=nz;return this;
  }
}
class Euler {
  constructor(x=0,y=0,z=0){this.x=x;this.y=y;this.z=z}
  set(x,y,z){this.x=x;this.y=y;this.z=z;return this}
  copy(e){this.x=e.x;this.y=e.y;this.z=e.z;return this}
}
const THREE = { Vector3: Vec3, Euler };

// ── PLAYER_CONFIG (movement constants – mirrored from client) ─────────────────
const PLAYER_CONFIG = {
  speed:  { walk:5, sprint:11, slide:13 },
  accel:  { ground:18, air:4, decel:22, dirChange:26, slide:5 },
  jump:   { impulse:7.5, gravity:-22, maxFall:24, coyoteTime:0.12, jumpBuffer:0.14 },
  slide:  { minSpeed:4, maxDuration:1.2, cooldown:1.8, friction:5, boostOnEntry:2 },
  combat: { shootCooldown:0.12, meleeCooldown:0.6, shootDamage:25, meleeDamage:40,
            shootRange:50, meleeRange:2.5 },
};

// =============================================================================
//  ECS CORE
// =============================================================================
class Entity {
  constructor(id){this.id=id;this.components={};}
  addComponent(c){this.components[c.constructor.name]=c;return this;}
  removeComponent(cls){delete this.components[cls.name];}
  get(cls){return this.components[cls.name];}
  has(cls){return!!this.components[cls.name];}
  hasAll(cls){return cls.every(c=>this.has(c));}
}

class World {
  constructor(){this.entities=new Map();this.systems=[];this._nextId=1;}
  createEntity(){const e=new Entity(String(this._nextId++));this.entities.set(e.id,e);return e;}
  removeEntity(id){this.entities.delete(id);}
  addSystem(s){s.world=this;this.systems.push(s);}
  getEntitiesWith(...cls){const out=[];for(const e of this.entities.values())if(cls.every(c=>e.has(c)))out.push(e);return out;}
  update(dt){for(const s of this.systems)s.update(dt);}
}

// =============================================================================
//  COMPONENTS
// =============================================================================
class Transform{constructor(x=0,y=0,z=0){this.pos=new Vec3(x,y,z);this.rot=new Euler();}}
class Faction{constructor(isPlayer=true){this.isPlayer=isPlayer;}}
class UnitInfo{constructor(type){this.type=type;}}
class Health{constructor(max){this.max=max;this.current=max;}}
class Energy{constructor(max){this.max=max;this.current=max;}}
class Movement{constructor(speed){this.speed=speed;this.velocity=new Vec3();}}
class Combat{constructor(range,damage,cooldown){this.range=range;this.damage=damage;this.cooldown=cooldown;this.timer=0;}}
class AIChip{constructor(json){this.json=json;this.intent=null;this.targetId=null;}}
class HardcodedAI{constructor(type){this.type=type;this.intent=null;this.targetId=null;}}
class Projectile{constructor(vel,damage,friendly,ownerId,maxDist=50){this.vel=vel;this.damage=damage;this.friendly=friendly;this.ownerId=ownerId;this.maxDist=maxDist;this.traveled=0;}}
class Crystal{constructor(energy=120){this.energy=energy;this.maxEnergy=energy;this.depleted=false;}}
class Inventory{constructor(cap=50){this.capacity=cap;this.stored=0;}
  get usedPercent(){return(this.stored/this.capacity)*100;}
  get freePercent(){return((this.capacity-this.stored)/this.capacity)*100;}
  get isFull(){return this.stored>=this.capacity;}
  get isEmpty(){return this.stored<=0;}}
class Building{constructor(type){this.type=type;this.storedEnergy=0;this.maxEnergy=type==='energySilo'?500:Infinity;}}
class MinerAI{constructor(){this.targetCrystalId=null;this.mineTimer=0;}}
class HaulerAI{constructor(){this.targetSiloId=null;}}
class SensorContext{constructor(){
  this.health=100;this.maxHealth=100;this.healthPercent=100;
  this.energy=100;this.maxEnergy=100;this.energyPercent=100;
  this.enemyCountInRange=0;this.nearestEnemyDistance=9999;
  this.nearestEnemyHealth=100;this.nearestEnemyHealthPercent=100;this.nearestEnemyId=null;
  this.nearestAllyDistance=9999;this.nearestAllyHealthPercent=100;this.allyCountInRange=0;
  this.distToNearestForwardbase=9999;
  this.inventoryUsedPercent=0;this.inventoryFreePercent=100;
}}
class PlayerComp{constructor(pid){this.playerId=pid;this.shootTimer=0;this.meleeTimer=0;
  this.vy=0;this.isGrounded=true;this.slideDur=0;this.slideCD=0;this.coyoteT=0;
  this.inputSeq=0;this.state='idle';}}

// =============================================================================
//  CHIP INTERPRETER
// =============================================================================
const ChipInterpreter = {
  evaluate(nodes, ctx) {
    if (!nodes||!nodes.length) return null;
    const n = nodes[0];
    if (n.type === 'action') return n.action;
    if (n.type === 'if') {
      const c = n.condition||{};
      const val = ctx[c.variable] ?? 0;
      const thresh = c.value ?? 0;
      let pass = false;
      switch(c.operator){
        case '<':  pass=val<thresh;  break;
        case '>':  pass=val>thresh;  break;
        case '<=': pass=val<=thresh; break;
        case '>=': pass=val>=thresh; break;
        case '==': pass=val==thresh; break;
        default:   pass=false;
      }
      return this.evaluate(pass ? n.true : n.false, ctx);
    }
    return null;
  }
};

// =============================================================================
//  SENSOR SYSTEM
// =============================================================================
class SensorSystem {
  update(dt) {
    const aiEntities = this.world.getEntitiesWith(Transform, Faction);
    for (const entity of aiEntities) {
      if (!entity.has(AIChip) && !entity.has(HardcodedAI)) continue;
      let ctx = entity.get(SensorContext);
      if (!ctx) { ctx = new SensorContext(); entity.addComponent(ctx); }
      const trans = entity.get(Transform);
      const fac   = entity.get(Faction);
      const hp    = entity.get(Health);
      ctx.healthPercent = hp ? (hp.current/hp.max)*100 : 100;
      if (hp) { ctx.health=hp.current; ctx.maxHealth=hp.max; }
      const inv = entity.get(Inventory);
      if (inv) { ctx.inventoryUsedPercent=inv.usedPercent; ctx.inventoryFreePercent=inv.freePercent; }
      let nearestDistSq=Infinity, nearestId=null, nearestHp=100;
      let enemiesInRange=0, alliesInRange=0;
      let nearAllyDist=9999, nearAllyHpPct=100;
      for (const other of aiEntities) {
        if (other.id===entity.id) continue;
        const oFac = other.get(Faction);
        const oTrans = other.get(Transform);
        const oHp   = other.get(Health);
        const distSq = trans.pos.distanceToSquared(oTrans.pos);
        if (oFac.isPlayer !== fac.isPlayer) {
          if (distSq < nearestDistSq) { nearestDistSq=distSq; nearestId=other.id; nearestHp=oHp?(oHp.current/oHp.max)*100:100; }
          if (distSq < 225) enemiesInRange++;
        } else {
          const d=Math.sqrt(distSq);
          if (d < nearAllyDist) { nearAllyDist=d; nearAllyHpPct=oHp?(oHp.current/oHp.max)*100:100; }
          if (distSq < 225) alliesInRange++;
        }
      }
      ctx.nearestEnemyDistance = nearestDistSq===Infinity?9999:Math.sqrt(nearestDistSq);
      ctx.nearestEnemyId=nearestId; ctx.nearestEnemyHealth=nearestHp; ctx.nearestEnemyHealthPercent=nearestHp;
      ctx.enemyCountInRange=enemiesInRange; ctx.allyCountInRange=alliesInRange;
      ctx.nearestAllyDistance=nearAllyDist; ctx.nearestAllyHealthPercent=nearAllyHpPct;
      let nearBaseDist=9999;
      for (const b of this.world.getEntitiesWith(Building,Transform)) {
        if (b.get(Building).type!=='forwardBase') continue;
        const d=trans.pos.distanceTo(b.get(Transform).pos);
        if (d<nearBaseDist) nearBaseDist=d;
      }
      ctx.distToNearestForwardbase=nearBaseDist;
    }
  }
}

class AIChipSystem {
  update(dt) {
    for (const e of this.world.getEntitiesWith(AIChip,SensorContext)) {
      const chip=e.get(AIChip); const ctx=e.get(SensorContext);
      chip.intent   = ChipInterpreter.evaluate(chip.json.nodes, ctx);
      chip.targetId = ctx.nearestEnemyId;
    }
  }
}

class EnemyAISystem {
  update(dt) {
    for (const e of this.world.getEntitiesWith(HardcodedAI,Transform,SensorContext)) {
      const ai=e.get(HardcodedAI); const ctx=e.get(SensorContext);
      ai.targetId=ctx.nearestEnemyId;
      ai.intent = ctx.nearestEnemyDistance<2.5?'attackNearestEnemy':'moveToNearestEnemy';
    }
  }
}

// =============================================================================
//  ACTION SYSTEM
// =============================================================================
class ActionSystem {
  update(dt) {
    const moveHelper = (entity, targetPos) => {
      const trans=entity.get(Transform); const mov=entity.get(Movement);
      if (!mov||!targetPos) return;
      const dir=new Vec3().subVectors(targetPos, trans.pos); dir.y=0;
      if (dir.lengthSq()<0.1) return;
      dir.normalize(); mov.velocity.copy(dir).multiplyScalar(mov.speed);
    };
    const fireAt = (entity, targetEnt) => {
      const trans=entity.get(Transform); const combat=entity.get(Combat);
      if (!combat||combat.timer>0) return;
      const tTrans=targetEnt.get(Transform);
      if (trans.pos.distanceTo(tTrans.pos)>combat.range) return;
      combat.timer=combat.cooldown;
      const dir=new Vec3().subVectors(tTrans.pos,trans.pos).normalize();
      const pos=trans.pos.clone(); pos.y+=0.8;
      ServerFactory.createProjectile(this.world, pos, dir, combat.damage,
        entity.get(Faction).isPlayer, entity.id);
      if (this.room) this.room.pendingEvents.push({
        type:'projectile', pos:{x:pos.x,y:pos.y,z:pos.z},
        dir:{x:dir.x,y:dir.y,z:dir.z}, friendly:entity.get(Faction).isPlayer
      });
    };

    for (const entity of this.world.getEntitiesWith(Transform,Faction)) {
      const chip = entity.get(AIChip)||entity.get(HardcodedAI);
      if (!chip) continue;
      const intent   = chip.intent;
      const targetId = chip.targetId;
      const trans    = entity.get(Transform);
      const mov      = entity.get(Movement);
      const combat   = entity.get(Combat);
      if (mov) mov.velocity.set(0,0,0);

      switch(intent) {
        case 'moveToNearestEnemy': {
          const t=targetId&&this.world.entities.get(targetId);
          if(t) moveHelper(entity, t.get(Transform).pos); break;
        }
        case 'moveToNearestAlly': {
          let best=null,bd=Infinity;
          for(const e of this.world.getEntitiesWith(Transform,Faction)){
            if(e.id===entity.id) continue;
            if(e.get(Faction).isPlayer!==entity.get(Faction).isPlayer) continue;
            const d=trans.pos.distanceTo(e.get(Transform).pos);
            if(d<bd){bd=d;best=e;}
          }
          if(best) moveHelper(entity, best.get(Transform).pos); break;
        }
        case 'moveToForwardbase': {
          let best=null,bd=Infinity;
          for(const e of this.world.getEntitiesWith(Building,Transform)){
            if(e.get(Building).type!=='forwardBase') continue;
            const d=trans.pos.distanceTo(e.get(Transform).pos);
            if(d<bd){bd=d;best=e;}
          }
          if(best) moveHelper(entity, best.get(Transform).pos); break;
        }
        case 'stop': break;
        case 'attackNearestEnemy': case 'targetNearestEnemy': {
          const t=targetId&&this.world.entities.get(targetId);
          if(t) { moveHelper(entity,t.get(Transform).pos); fireAt(entity,t); } break;
        }
        case 'targetLowestHealthEnemy': {
          let best=null,bHp=Infinity;
          for(const e of this.world.getEntitiesWith(Transform,Faction,Health)){
            if(e.get(Faction).isPlayer===entity.get(Faction).isPlayer) continue;
            const hp=e.get(Health).current, d=trans.pos.distanceTo(e.get(Transform).pos);
            if(d<=combat?.range&&hp<bHp){bHp=hp;best=e;}
          }
          if(best) fireAt(entity,best); break;
        }
        case 'targetHighestHealthEnemy': {
          let best=null,bHp=-1;
          for(const e of this.world.getEntitiesWith(Transform,Faction,Health)){
            if(e.get(Faction).isPlayer===entity.get(Faction).isPlayer) continue;
            const hp=e.get(Health).current, d=trans.pos.distanceTo(e.get(Transform).pos);
            if(d<=combat?.range&&hp>bHp){bHp=hp;best=e;}
          }
          if(best) fireAt(entity,best); break;
        }
      }
    }
  }
}

class MovementSystem {
  update(dt) {
    for (const e of this.world.getEntitiesWith(Transform,Movement)) {
      if (e.has(PlayerComp)) continue; // player moved by ServerInputSystem
      const trans=e.get(Transform); const mov=e.get(Movement);
      trans.pos.addScaledVector(mov.velocity, dt);
      trans.pos.x=Math.max(-48,Math.min(48,trans.pos.x));
      trans.pos.z=Math.max(-48,Math.min(48,trans.pos.z));
    }
  }
}

class CombatTickSystem {
  update(dt) {
    for (const e of this.world.getEntitiesWith(Combat))
      if (e.get(Combat).timer>0) e.get(Combat).timer-=dt;
  }
}

// =============================================================================
//  PROJECTILE SYSTEM (server – no visuals)
// =============================================================================
class ProjectileSystem {
  update(dt) {
    for (const e of this.world.getEntitiesWith(Projectile,Transform)) {
      const proj=e.get(Projectile); const trans=e.get(Transform);
      const step=proj.vel.clone().multiplyScalar(dt);
      trans.pos.add(step);
      proj.traveled+=step.length();
      if (proj.traveled>proj.maxDist) { this.world.removeEntity(e.id); continue; }
      // Collision with enemies
      const friendly=proj.friendly;
      for (const target of this.world.getEntitiesWith(Transform,Health,Faction)) {
        if (target.get(Faction).isPlayer===friendly) continue;
        if (trans.pos.distanceToSquared(target.get(Transform).pos)<1.5) {
          const hp=target.get(Health);
          hp.current=Math.max(0,hp.current-proj.damage);
          if (this.room) this.room.pendingEvents.push({
            type:'hit', targetId:target.id, damage:proj.damage,
            pos:{x:trans.pos.x,y:trans.pos.y,z:trans.pos.z}
          });
          if (hp.current<=0) {
            if (this.room) this.room.pendingEvents.push({type:'death',entityId:target.id});
            this.world.removeEntity(target.id);
          }
          this.world.removeEntity(e.id);
          break;
        }
      }
    }
  }
}

// =============================================================================
//  SPAWNER SYSTEM
// =============================================================================
class SpawnerSystem {
  constructor(){this.timer=0;this.interval=12;this.maxEnemies=10;}
  update(dt) {
    this.timer-=dt;
    if(this.timer>0) return;
    this.timer=this.interval;
    const enemies=this.world.getEntitiesWith(HardcodedAI).length;
    if(enemies>=this.maxEnemies) return;
    const angle=Math.random()*Math.PI*2, d=38+Math.random()*8;
    ServerFactory.createEnemy(this.world, Math.cos(angle)*d, Math.sin(angle)*d);
  }
}

class CrystalSpawnSystem {
  constructor(){this.timer=0;this.interval=18;this.maxCrystals=10;}
  update(dt){
    this.timer-=dt; if(this.timer>0) return; this.timer=this.interval;
    if(this.world.getEntitiesWith(Crystal).length>=this.maxCrystals) return;
    const a=Math.random()*Math.PI*2, d=18+Math.random()*28;
    ServerFactory.createCrystalCluster(this.world, Math.cos(a)*d, Math.sin(a)*d);
  }
}

// =============================================================================
//  MINER SYSTEM
// =============================================================================
class MinerSystem {
  update(dt){
    for(const e of this.world.getEntitiesWith(MinerAI,AIChip,Transform,Movement,Inventory)){
      const miner=e.get(MinerAI); const chip=e.get(AIChip);
      const trans=e.get(Transform); const mov=e.get(Movement); const inv=e.get(Inventory);
      const intent=chip.intent;
      const OWNED=['findNearestCrystal','findRichestCrystal','mine','dropOffAtNearestSilo','dropOffAtNearestForwardbase'];
      if(OWNED.includes(intent)) mov.velocity.set(0,0,0);
      switch(intent){
        case 'findNearestCrystal': miner.targetCrystalId=this._findCrystal(trans.pos,false); break;
        case 'findRichestCrystal': miner.targetCrystalId=this._findCrystal(trans.pos,true);  break;
        case 'mine': this._doMine(e,miner,trans,mov,inv,dt); break;
        case 'dropOffAtNearestSilo':       this._doDeposit(e,miner,trans,mov,inv,'energySilo',dt); break;
        case 'dropOffAtNearestForwardbase':this._doDeposit(e,miner,trans,mov,inv,'forwardBase',dt); break;
      }
    }
  }
  _findCrystal(pos,richest){
    let bestId=null,bestScore=richest?-1:Infinity;
    for(const e of this.world.getEntitiesWith(Crystal,Transform)){
      if(e.get(Crystal).depleted) continue;
      const d=pos.distanceTo(e.get(Transform).pos);
      const score=richest?e.get(Crystal).energy:d;
      if(richest?score>bestScore:score<bestScore){bestScore=score;bestId=e.id;}
    }
    return bestId;
  }
  _doMine(entity,miner,trans,mov,inv,dt){
    if(inv.isFull) return;
    const ce=miner.targetCrystalId&&this.world.entities.get(miner.targetCrystalId);
    if(!ce||ce.get(Crystal).depleted){miner.targetCrystalId=this._findCrystal(trans.pos,false);return;}
    const dist=trans.pos.distanceTo(ce.get(Transform).pos);
    if(dist>2.5){const dir=new Vec3().subVectors(ce.get(Transform).pos,trans.pos).normalize();mov.velocity.copy(dir).multiplyScalar(mov.speed);}
    else{
      miner.mineTimer-=dt;
      if(miner.mineTimer<=0){miner.mineTimer=0.5;const crystal=ce.get(Crystal);
        const amt=Math.min(10,crystal.energy,inv.capacity-inv.stored);
        crystal.energy-=amt;inv.stored+=amt;if(crystal.energy<=0)crystal.depleted=true;}
    }
  }
  _doDeposit(entity,miner,trans,mov,inv,type,dt){
    if(inv.isEmpty) return;
    let best=null,bd=Infinity;
    for(const b of this.world.getEntitiesWith(Building,Transform)){
      if(b.get(Building).type!==type) continue;
      const d=trans.pos.distanceTo(b.get(Transform).pos);
      if(d<bd){bd=d;best=b;}
    }
    if(!best) return;
    if(bd>2.5){const dir=new Vec3().subVectors(best.get(Transform).pos,trans.pos).normalize();mov.velocity.copy(dir).multiplyScalar(mov.speed);}
    else{const bld=best.get(Building);
      if(type==='forwardBase')this.room&&(this.room.totalEnergy+=inv.stored);
      else bld.storedEnergy=Math.min(bld.maxEnergy,bld.storedEnergy+inv.stored);
      inv.stored=0;}
  }
}

// =============================================================================
//  HAULER SYSTEM
// =============================================================================
class HaulerSystem {
  update(dt){
    for(const e of this.world.getEntitiesWith(HaulerAI,AIChip,Transform,Movement,Inventory)){
      const hauler=e.get(HaulerAI);const chip=e.get(AIChip);
      const trans=e.get(Transform);const mov=e.get(Movement);const inv=e.get(Inventory);
      const intent=chip.intent;
      const OWNED=['findNearestSilo','findFullestSilo','collectEnergy','deliverToForwardbase'];
      if(OWNED.includes(intent)) mov.velocity.set(0,0,0);
      switch(intent){
        case 'findNearestSilo': hauler.targetSiloId=this._findSilo(trans.pos,false); break;
        case 'findFullestSilo': hauler.targetSiloId=this._findSilo(trans.pos,true);  break;
        case 'collectEnergy':   this._doCollect(e,hauler,trans,mov,inv,dt);  break;
        case 'deliverToForwardbase': this._doDeliver(e,hauler,trans,mov,inv,dt); break;
      }
    }
  }
  _findSilo(pos,fullest){
    let bestId=null,bestScore=fullest?-1:Infinity;
    for(const e of this.world.getEntitiesWith(Building,Transform)){
      if(e.get(Building).type!=='energySilo') continue;
      const d=pos.distanceTo(e.get(Transform).pos);
      const score=fullest?e.get(Building).storedEnergy:d;
      if(fullest?score>bestScore:score<bestScore){bestScore=score;bestId=e.id;}
    }
    return bestId;
  }
  _doCollect(entity,hauler,trans,mov,inv,dt){
    if(inv.isFull) return;
    const se=hauler.targetSiloId&&this.world.entities.get(hauler.targetSiloId);
    if(!se){hauler.targetSiloId=this._findSilo(trans.pos,true);return;}
    const dist=trans.pos.distanceTo(se.get(Transform).pos);
    if(dist>2.5){const dir=new Vec3().subVectors(se.get(Transform).pos,trans.pos).normalize();mov.velocity.copy(dir).multiplyScalar(mov.speed);}
    else{const bld=se.get(Building);const amt=Math.min(bld.storedEnergy,inv.capacity-inv.stored);bld.storedEnergy-=amt;inv.stored+=amt;}
  }
  _doDeliver(entity,hauler,trans,mov,inv,dt){
    if(inv.isEmpty) return;
    let best=null,bd=Infinity;
    for(const b of this.world.getEntitiesWith(Building,Transform)){
      if(b.get(Building).type!=='forwardBase') continue;
      const d=trans.pos.distanceTo(b.get(Transform).pos);
      if(d<bd){bd=d;best=b;}
    }
    if(!best) return;
    if(bd>2.5){const dir=new Vec3().subVectors(best.get(Transform).pos,trans.pos).normalize();mov.velocity.copy(dir).multiplyScalar(mov.speed);}
    else{this.room&&(this.room.totalEnergy+=inv.stored);inv.stored=0;}
  }
}

// =============================================================================
//  SERVER INPUT SYSTEM  – applies queued client inputs to player entities
// =============================================================================
class ServerInputSystem {
  constructor(room){this.room=room;}
  update(dt){
    const C=PLAYER_CONFIG;
    for(const [sid,pinfo] of this.room.players){
      const input=pinfo.pendingInput; if(!input) continue;
      const e=pinfo.entity;
      const trans=e.get(Transform); const pc=e.get(PlayerComp);
      const mov=e.get(Movement);

      pc.shootTimer = Math.max(0, pc.shootTimer - dt);
      pc.meleeTimer = Math.max(0, pc.meleeTimer - dt);
      pc.slideCD    = Math.max(0, pc.slideCD - dt);

      // Yaw
      trans.rot.y -= (input.dx||0) * 0.002;

      // WASD direction (world-space, relative to yaw)
      const fwd  = input.keys.w ? 1 : input.keys.s ? -1 : 0;
      const strafe = input.keys.d ? 1 : input.keys.a ? -1 : 0;
      const hasInput = fwd!==0||strafe!==0;
      const isSprint = input.keys.shift && hasInput;
      const targetSpd = isSprint ? C.speed.sprint : C.speed.walk;

      if(hasInput){
        const yaw=trans.rot.y;
        const wx=strafe*Math.cos(yaw)+fwd*Math.sin(yaw);
        const wz=-strafe*Math.sin(yaw)+fwd*Math.cos(yaw);
        const accel=pc.isGrounded?C.accel.ground:C.accel.air;
        mov.velocity.x+=(wx*targetSpd-mov.velocity.x)*Math.min(1,accel*dt);
        mov.velocity.z+=(wz*targetSpd-mov.velocity.z)*Math.min(1,accel*dt);
      } else {
        const decel=C.accel.decel*dt;
        const spd=Math.sqrt(mov.velocity.x*mov.velocity.x+mov.velocity.z*mov.velocity.z);
        if(spd>0){const f=Math.max(0,spd-decel)/spd;mov.velocity.x*=f;mov.velocity.z*=f;}
      }

      // Gravity + jump
      pc.coyoteT=Math.max(0,pc.coyoteT-dt);
      if(pc.isGrounded) pc.coyoteT=C.jump.coyoteTime;
      if(input.keys.space && pc.coyoteT>0){pc.vy=C.jump.impulse;pc.isGrounded=false;pc.coyoteT=0;}
      if(!pc.isGrounded){
        pc.vy=Math.max(pc.vy+C.jump.gravity*dt,-C.jump.maxFall);
        trans.pos.y+=pc.vy*dt;
        if(trans.pos.y<=0){trans.pos.y=0;pc.isGrounded=true;pc.vy=0;}
      }

      trans.pos.addScaledVector(mov.velocity,dt);
      trans.pos.x=Math.max(-48,Math.min(48,trans.pos.x));
      trans.pos.z=Math.max(-48,Math.min(48,trans.pos.z));

      // Shoot
      if(input.shoot && pc.shootTimer<=0){
        pc.shootTimer=C.combat.shootCooldown;
        const pitch=input.pitch||0; const yaw=trans.rot.y;
        const dir=new Vec3(Math.sin(yaw)*Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw)*Math.cos(pitch));
        const pos=trans.pos.clone(); pos.y+=1.4;
        ServerFactory.createProjectile(this.world, pos, dir, C.combat.shootDamage, true, e.id);
        this.room.pendingEvents.push({type:'projectile',pos:{x:pos.x,y:pos.y,z:pos.z},dir:{x:dir.x,y:dir.y,z:dir.z},friendly:true,ownerId:pinfo.playerId});
      }
      // Melee
      if(input.melee && pc.meleeTimer<=0){
        pc.meleeTimer=C.combat.meleeCooldown;
        const yaw=trans.rot.y;
        const ahead=new Vec3(Math.sin(yaw),0,-Math.cos(yaw));
        for(const t of this.world.getEntitiesWith(Transform,Health,Faction)){
          if(t.get(Faction).isPlayer) continue;
          if(trans.pos.distanceTo(t.get(Transform).pos)<C.combat.meleeRange){
            const hp=t.get(Health); hp.current=Math.max(0,hp.current-C.combat.meleeDamage);
            this.room.pendingEvents.push({type:'hit',targetId:t.id,damage:C.combat.meleeDamage,pos:{x:trans.pos.x,y:trans.pos.y,z:trans.pos.z}});
            if(hp.current<=0){this.room.pendingEvents.push({type:'death',entityId:t.id});this.world.removeEntity(t.id);}
          }
        }
      }
      // Placement commands
      if(input.place){
        const yaw=trans.rot.y;
        const px=trans.pos.x+Math.sin(yaw)*5;
        const pz=trans.pos.z-Math.cos(yaw)*5;
        switch(input.place){
          case 'turret':     ServerFactory.createTurret(this.world,px,pz,input.chipData||null); break;
          case 'robot':      ServerFactory.createRobot(this.world,px,pz,input.chipData||null); break;
          case 'miner':      ServerFactory.createMiner(this.world,px,pz,input.chipData||null); break;
          case 'hauler':     ServerFactory.createHauler(this.world,px,pz,input.chipData||null); break;
          case 'forwardBase':ServerFactory.createForwardBase(this.world,px,pz); break;
          case 'energySilo': ServerFactory.createEnergySilo(this.world,px,pz); break;
        }
      }

      // Derive state for client animation
      const spd=Math.sqrt(mov.velocity.x*mov.velocity.x+mov.velocity.z*mov.velocity.z);
      pc.state = !pc.isGrounded?'air':(spd>C.speed.sprint*0.7?'sprint':spd>1?'walk':'idle');
      pinfo.pendingInput=null;
    }
  }
}

// =============================================================================
//  SERVER FACTORY (no Three.js mesh creation)
// =============================================================================
const FALLBACK_CHIP = { name:'Default', chipType:'robot', nodes:[{type:'action',action:'stop'}] };
const ServerFactory = {
  createProjectile(world,pos,dir,damage,friendly,ownerId){
    const vel=dir.clone().multiplyScalar(45);
    return world.createEntity()
      .addComponent(new Transform(pos.x,pos.y,pos.z))
      .addComponent(new Projectile(vel,damage,friendly,ownerId));
  },
  createTurret(world,x,z,chipData){
    return world.createEntity()
      .addComponent(new Transform(x,0,z)).addComponent(new Faction(true))
      .addComponent(new UnitInfo('Turret')).addComponent(new Health(150))
      .addComponent(new Combat(14,30,0.8))
      .addComponent(new AIChip(JSON.parse(JSON.stringify(chipData||FALLBACK_CHIP))));
  },
  createRobot(world,x,z,chipData){
    return world.createEntity()
      .addComponent(new Transform(x,0,z)).addComponent(new Faction(true))
      .addComponent(new UnitInfo('Robot')).addComponent(new Health(100))
      .addComponent(new Movement(4)).addComponent(new Combat(12,20,0.6))
      .addComponent(new AIChip(JSON.parse(JSON.stringify(chipData||FALLBACK_CHIP))));
  },
  createMiner(world,x,z,chipData){
    return world.createEntity()
      .addComponent(new Transform(x,0,z)).addComponent(new Faction(true))
      .addComponent(new UnitInfo('MinerBot')).addComponent(new Health(70))
      .addComponent(new Movement(3.5)).addComponent(new Inventory(60))
      .addComponent(new MinerAI())
      .addComponent(new AIChip(JSON.parse(JSON.stringify(chipData||FALLBACK_CHIP))));
  },
  createHauler(world,x,z,chipData){
    return world.createEntity()
      .addComponent(new Transform(x,0,z)).addComponent(new Faction(true))
      .addComponent(new UnitInfo('HaulerBot')).addComponent(new Health(90))
      .addComponent(new Movement(3)).addComponent(new Inventory(150))
      .addComponent(new HaulerAI())
      .addComponent(new AIChip(JSON.parse(JSON.stringify(chipData||FALLBACK_CHIP))));
  },
  createForwardBase(world,x,z){
    return world.createEntity()
      .addComponent(new Transform(x,0,z)).addComponent(new Faction(true))
      .addComponent(new UnitInfo('ForwardBase')).addComponent(new Building('forwardBase'));
  },
  createEnergySilo(world,x,z){
    return world.createEntity()
      .addComponent(new Transform(x,0,z)).addComponent(new Faction(true))
      .addComponent(new UnitInfo('EnergySilo')).addComponent(new Building('energySilo'));
  },
  createCrystalCluster(world,x,z){
    return world.createEntity()
      .addComponent(new Transform(x,0,z))
      .addComponent(new Crystal(100+Math.floor(Math.random()*60)));
  },
  createEnemy(world,x,z){
    return world.createEntity()
      .addComponent(new Transform(x,0,z)).addComponent(new Faction(false))
      .addComponent(new UnitInfo('VailGhost')).addComponent(new Health(50))
      .addComponent(new Movement(3.5)).addComponent(new HardcodedAI('VailGhost'))
      .addComponent(new Combat(2.5,20,1.0));
  },
  createPlayer(world,pid){
    const e=world.createEntity()
      .addComponent(new Transform(0,0,0)).addComponent(new Faction(true))
      .addComponent(new UnitInfo('Player')).addComponent(new Health(100))
      .addComponent(new Energy(100)).addComponent(new Movement(5))
      .addComponent(new PlayerComp(pid));
    return e;
  }
};

// =============================================================================
//  GAME ROOM
// =============================================================================
class GameRoom {
  constructor(id){
    this.id=id; this.players=new Map(); this.world=new World();
    this.tick=0; this.totalEnergy=0; this.pendingEvents=[];
    this._setupWorld();
  }
  _setupWorld(){
    const world=this.world;
    const sis=new ServerInputSystem(this); sis.world=world;
    world.systems.push(sis);
    const addSys=(S)=>{const s=new S();s.world=world;if(s.room!==undefined||S===MinerSystem||S===HaulerSystem)s.room=this;world.systems.push(s);};
    addSys(SensorSystem); addSys(AIChipSystem); addSys(EnemyAISystem);
    const as=new ActionSystem();as.world=world;as.room=this;world.systems.push(as);
    addSys(MovementSystem); addSys(CombatTickSystem);
    const ps=new ProjectileSystem();ps.world=world;ps.room=this;world.systems.push(ps);
    addSys(SpawnerSystem); addSys(CrystalSpawnSystem);
    const ms=new MinerSystem();ms.world=world;ms.room=this;world.systems.push(ms);
    const hs=new HaulerSystem();hs.world=world;hs.room=this;world.systems.push(hs);

    ServerFactory.createForwardBase(world,6,0);
    ServerFactory.createEnergySilo(world,-6,0);
    for(let i=0;i<5;i++){
      const a=(i/5)*Math.PI*2, d=20+Math.random()*14;
      ServerFactory.createCrystalCluster(world,Math.cos(a)*d,Math.sin(a)*d);
    }
  }
  addPlayer(ws, playerId){
    const entity=ServerFactory.createPlayer(this.world, playerId);
    // Spawn offset per player count
    const n=this.players.size;
    entity.get(Transform).pos.set(Math.cos(n*1.5)*4, 0, Math.sin(n*1.5)*4);
    this.players.set(playerId, {ws, playerId, entity, pendingInput:null});
    const spawnPos=entity.get(Transform).pos;
    this._send(ws,{type:'init', playerId, tick:this.tick,
      spawnPos:{x:spawnPos.x,y:spawnPos.y,z:spawnPos.z}});
    this._broadcastExcept(playerId,{type:'playerJoined',playerId});
  }
  removePlayer(playerId){
    const p=this.players.get(playerId);
    if(p) this.world.removeEntity(p.entity.id);
    this.players.delete(playerId);
    this._broadcastAll({type:'playerLeft',playerId});
  }
  handleInput(playerId, msg){
    const p=this.players.get(playerId);
    if(p) p.pendingInput=msg;
  }
  update(dt){
    this.world.update(dt);
    this.tick++;
    if(this.tick%SNAP_EVERY===0) this._broadcast();
  }
  _broadcast(){
    const snap=this._buildSnapshot();
    const msg=JSON.stringify(snap);
    for(const p of this.players.values()) this._sendRaw(p.ws,msg);
    this.pendingEvents=[];
  }
  _buildSnapshot(){
    const players=[], entities=[], crystals=[];
    for(const p of this.players.values()){
      const e=p.entity; const trans=e.get(Transform); const hp=e.get(Health);
      const pc=e.get(PlayerComp); const mov=e.get(Movement);
      players.push({id:p.playerId,
        pos:{x:trans.pos.x,y:trans.pos.y,z:trans.pos.z},
        rot:trans.rot.y, vel:{x:mov.velocity.x,y:pc.vy||0,z:mov.velocity.z},
        health:hp.current, maxHealth:hp.max, state:pc.state||'idle'});
    }
    for(const [id,e] of this.world.entities){
      if(e.has(PlayerComp)||e.has(Projectile)) continue;
      const trans=e.get(Transform); if(!trans) continue;
      const hp=e.get(Health); const ui=e.get(UnitInfo); const fac=e.get(Faction);
      const bld=e.get(Building); const cry=e.get(Crystal); const inv=e.get(Inventory);
      entities.push({ id, type:ui?.type||'Unknown',
        pos:{x:trans.pos.x,y:trans.pos.y,z:trans.pos.z},
        rot:trans.rot.y,
        health:hp?.current, maxHealth:hp?.max,
        faction:fac?.isPlayer??true,
        building:bld?{type:bld.type,stored:bld.storedEnergy}:null,
        crystal:cry?{energy:cry.energy,max:cry.maxEnergy,depleted:cry.depleted}:null,
        inventory:inv?{used:inv.stored,cap:inv.capacity}:null });
    }
    return {type:'snapshot', tick:this.tick, ts:Date.now(),
      players, entities, events:this.pendingEvents, energy:this.totalEnergy};
  }
  _send(ws,obj){this._sendRaw(ws,JSON.stringify(obj));}
  _sendRaw(ws,str){try{if(ws.readyState===WebSocket.OPEN)ws.send(str);}catch(e){}}
  _broadcastAll(obj){const s=JSON.stringify(obj);for(const p of this.players.values())this._sendRaw(p.ws,s);}
  _broadcastExcept(skipId,obj){const s=JSON.stringify(obj);for(const p of this.players.values())if(p.playerId!==skipId)this._sendRaw(p.ws,s);}
  get isEmpty(){return this.players.size===0;}
  get isFull(){return this.players.size>=ROOM_MAX;}
}

// =============================================================================
//  MATCHMAKER
// =============================================================================
class Matchmaker {
  constructor(){this.queue=[];this.rooms=new Map();this._matchTimer=null;}
  enqueue(ws, playerId){
    this.queue.push({ws,playerId});
    this._send(ws,{type:'waiting',count:this.queue.length});
    if(this.queue.length>=2) this._formRoom();
    else if(!this._matchTimer) this._matchTimer=setTimeout(()=>{if(this.queue.length>0)this._formRoom();this._matchTimer=null;},MATCH_WAIT);
  }
  _formRoom(){
    const roomId=`room-${uid()}`;
    const room=new GameRoom(roomId);
    while(this.queue.length>0&&!room.isFull){
      const p=this.queue.shift();
      room.addPlayer(p.ws,p.playerId);
      this.rooms.set(p.playerId,room);
    }
    if(this._matchTimer){clearTimeout(this._matchTimer);this._matchTimer=null;}
    this._startLoop(room);
    console.log(`[room ${roomId}] started with ${room.players.size} player(s)`);
  }
  _startLoop(room){
    let last=Date.now();
    const interval=setInterval(()=>{
      if(room.isEmpty){clearInterval(interval);this.rooms.delete(room.id);return;}
      const now=Date.now(); const dt=Math.min((now-last)/1000,0.1); last=now;
      room.update(dt);
    },TICK_MS);
  }
  handleInput(playerId,msg){
    const room=this.rooms.get(playerId);
    if(room) room.handleInput(playerId,msg);
  }
  removePlayer(playerId){
    const room=this.rooms.get(playerId);
    if(room){room.removePlayer(playerId);this.rooms.delete(playerId);}
    this.queue=this.queue.filter(p=>p.playerId!==playerId);
  }
  _send(ws,obj){try{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(obj));}catch(e){}}
}

// =============================================================================
//  EXPRESS + WEBSOCKET SERVER
// =============================================================================
const app        = express();
const server     = http.createServer(app);
const wss        = new WebSocket.Server({server});
const matchmaker = new Matchmaker();

app.use(express.static(path.join(__dirname,'public')));

wss.on('connection', ws => {
  const playerId = `p-${uid()}`;
  console.log(`[+] ${playerId} connected`);
  matchmaker.enqueue(ws, playerId);

  ws.on('message', raw => {
    let msg;
    try { msg=JSON.parse(raw); } catch(e){return;}
    if(msg.type==='input') matchmaker.handleInput(playerId, msg);
  });

  ws.on('close', () => {
    console.log(`[-] ${playerId} disconnected`);
    matchmaker.removePlayer(playerId);
  });

  ws.on('error', err => console.error(`[!] ${playerId}:`, err.message));
});

server.listen(PORT, () => console.log(`Signals of Archfield server on :${PORT}`));