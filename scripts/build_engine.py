"""Port the supplied physics methods to the tournament's offline runtime."""
from pathlib import Path
import re
root = Path(__file__).resolve().parents[1]
src = root / "vendor/MultiOgarII/src"
def read(p):
    return (src / p).read_text(encoding="utf-8")
def plain(p):
    return re.sub(r"^.*(?:require\(|module\.exports|Virus\.prototype).*$", "", read(p), flags=re.M)
code = """// Match runtime adapted from MultiOgarII. See the bundled Apache-2.0 license.
Object.defineProperty(Array.prototype, 'removeUnsorted', { value(item) {
    const i = this.indexOf(item);
    if (i >= 0) { this[i] = this[this.length - 1]; this.pop(); }
}, configurable: true });
"""
code += read("config.js").replace("module.exports =", "const defaults =") + ";\n"
for f in ["modules/QuadNode.js","modules/Vec2.js","entity/Cell.js","entity/Food.js","entity/Virus.js","entity/EjectedMass.js","entity/PlayerCell.js"]:
    code += plain(f).replace("this.owner.socket.client.sendPacket(new Packet.AddNode(this.owner, this));","") + "\n"
code += "const Entity = { Food, Virus, EjectedMass, PlayerCell };\nclass Physics {\n"
server = read("Server.js")
def method(name):
    return re.search(r"^    "+name+r"\([^\n]*\) \{.*?^    \}", server, re.S|re.M).group()
for name in ("setBorder addNode removeNode movePlayer updateSizeDecay boostCell autoSplit updateNodeQuad checkCellCollision checkRigidCollision resolveRigidCollision resolveCollision splitPlayerCell randomPos safeSpawn spawnFood spawnVirus spawnCells willCollide splitCells canEjectMass ejectMass shootVirus").split():
    code += method(name).replace("Math.random()", "this.random()") + "\n"
code = code.replace("2 * Math.PI * Math.random()", "2 * Math.PI * this.server.random()")
step = method("mainLoop").split("// Move moving nodes first")[1].split("this.mode.onTick(this);")[0]
code += "    step() {\n" + step + "this.ticks++;\n    }\n}\n"
def build_physics():
    return code
