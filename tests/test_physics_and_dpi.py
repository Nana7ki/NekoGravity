import pytest

from nekogravity.physics.desktop_env import DesktopEnv, Ledge, Monitor, Rect
from nekogravity.physics.state_machine import PetPhysics


@pytest.mark.parametrize("dpi", [96, 120, 144, 168, 192])
def test_dpi(dpi):
    secondary = Monitor("negative", Rect(-1920, -300, 0, 780), Rect(-1860, -300, 0, 780), dpi)
    logical = secondary.physical_to_logical(-1600, 10)
    assert logical == pytest.approx((-1920+320*96/dpi, -300+310*96/dpi))
    assert secondary.logical_to_physical(*logical) == pytest.approx((-1600, 10))
    primary = Monitor("main", Rect(0, 0, 1920, 1080), Rect(0, 40, 1920, 1080))
    screens = [secondary, primary]
    env = DesktopEnv(lambda: (screens, []))
    assert env.clamp(-1920, -400, 112, 112) == (-1860, -300)
    screens.pop(0)
    assert env.hotplug(-1600, 10, 112, 112) == (0, 40)
    assert env.clamp(2000, 2000, 112, 112) == (1808, 968)


def test_gait_and_edges():
    pet = PetPhysics(Rect(0, 0, 400, 1000))
    pet.command("walk", facing="left")
    events = 0
    for _ in range(48):
        old = pet.x
        frame = pet.tick()
        assert frame.flip and frame.facing == "left"
        assert old-frame.x == (2 if frame.index in (1, 3) else 0)
        events += frame.footstep
        assert .98 < frame.scale_y < 1.02
    assert events == 4
    assert any(pet.tick().state == "peek" for _ in range(400))


def test_impact_and_landing():
    pet = PetPhysics(Rect(0, 0, 500, 1000))
    with pytest.raises(ValueError):
        pet.command("dizzy")
    for speed, expected in [(0, "idle"), (720, "dizzy")]:
        pet.drag_to(150, 0)
        pet.release(vy=speed)
        while pet.state == "thrown":
            frame = pet.tick()
        assert frame.state == expected and frame.y == 1000
    pet.drag_to(150, 0)
    pet.release(5, 20)
    while pet.state == "thrown":
        frame = pet.tick(ledges=(Ledge(0, 500, 50),))
    assert frame.state == "idle" and frame.y == 50


def test_activity_priority_and_lock():
    pet = PetPhysics(Rect(0, 0, 200, 400), locked=True)
    assert all(pet.tick().state == "idle" for _ in range(600))
    pet.drag_to(100, 400)
    assert pet.tick("working").state == "drag"
    pet.release()
    pet.tick()
    assert pet.tick().state == "work"
    assert pet.tick("thinking").state == "curious"
    pet.command("eat")
    assert pet.tick("sleeping").state == "eat"
    for _ in range(110):
        pet.tick()
    assert pet.state == "sleep"
    assert pet.tick("waiting").state == "idle"
    pet.run_to(113)
    for _ in range(30):
        pet.tick()
    assert pet.x == 113
    pet.command("walk")
    for _ in range(12):
        pet.tick()
    assert pet.x > 113



def test_lost_ledge_and_short_gait():
    pet = PetPhysics(Rect(-100, 0, 200, 900), frames={"walk": 2})
    pet.drag_to(0, 5)
    pet.release()
    while pet.state == "thrown":
        pet.tick(ledges=(Ledge(-20, 50, 30),))
    assert pet.y == 30
    assert pet.tick().state == "thrown"
    while pet.state == "thrown":
        pet.tick()
    assert pet.y == 900 and pet.state == "idle"
    pet.command("walk", facing="right")
    for _ in range(12):
        frame = pet.tick()
    assert frame.x > 0

