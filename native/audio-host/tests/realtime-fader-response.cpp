#include "../src/realtime-audio.h"
#include <iostream>
#include <memory>

namespace {
constexpr unsigned blockFrames = 128;
constexpr float amplitude = .25f;

void require(bool condition, const char* message) {
  if (!condition) throw std::runtime_error(message);
}

void measure(unsigned rate, bool afterSnapshot) {
  using namespace bb::realtime;
  auto engine = std::make_unique<Engine>();
  engine->rate = rate;
  engine->reserveSeconds = .24;
  engine->mixer.prepare(rate);
  constexpr double renderStart = 10;
  const auto enqueue = [&](unsigned count, double captureTime) {
    const auto written = engine->output.pushBatch(count, [&](unsigned frame, StemFrame& sample) {
      sample = {{amplitude, -amplitude, 0, 0, 0, 0, 0, 0}, captureTime + frame / double(rate)};
      return true;
    });
    require(written == count, "enqueue known signal");
  };
  enqueue(blockFrames, 9.5);
  engine->mixer.beginBlock();
  engine->render(renderStart - engine->reserveSeconds);
  for (unsigned frame = 0; frame < blockFrames; ++frame)
    engine->render(renderStart + frame / double(rate));
  engine->mixer.endBlock();
  require(engine->rendered == blockFrames && engine->envelope == 1.f, "warm render fade");

  const unsigned queued = rate / 2;
  enqueue(queued, 9.5 + blockFrames / double(rate));
  require(engine->output.size() == queued, "a 500 ms hop is queued when the fader changes");

  std::array<float, StemMixer::tracks * StemMixer::controls> targets;
  targets.fill(1.f);
  targets[0] = targets[1] = 0.f;
  if (afterSnapshot) engine->mixer.beginBlock();
  engine->mixer.setTargets(targets.data());
  if (!afterSnapshot) engine->mixer.beginBlock();
  const double minus3 = std::pow(10., -3. / 20.);
  unsigned at3 = rate, at40 = rate;
  const double publishedAt = renderStart + blockFrames / double(rate);
  for (unsigned frame = 0; frame < rate / 20; ++frame) {
    if (frame && frame % blockFrames == 0) {
      engine->mixer.endBlock();
      engine->mixer.beginBlock();
    }
    const auto output = engine->render(publishedAt + frame / double(rate));
    require(output.left == -output.right, "fader preserves stereo balance");
    const auto ratio = output.left / amplitude;
    if (ratio <= minus3) at3 = std::min(at3, frame);
    if (ratio <= .01) at40 = std::min(at40, frame);
  }
  engine->mixer.endBlock();
  require(engine->output.size() > rate * .4 && engine->underruns == 0, "queued audio remains during the fader ramp");

  const unsigned blockWait = afterSnapshot ? blockFrames : 0;
  const auto rampSample = [=](double decibels) {
    return blockWait + static_cast<unsigned>(std::ceil(.003 * rate * decibels * std::log(10.) / 20.)) - 1;
  };
  require(std::abs(double(at3) - rampSample(3)) <= 1 && std::abs(double(at40) - rampSample(40)) <= 1,
    "fader crossings match the three-millisecond time constant within one frame");
  std::cout << Json{{"rate", rate}, {"queuedMs", 500}, {"blockFrames", blockFrames},
    {"publishPhase", afterSnapshot ? "after snapshot" : "before snapshot"},
    {"minus3dBMs", at3 * 1000. / rate}, {"minus40dBMs", at40 * 1000. / rate}}.dump() << '\n';
}
}

int main() {
  try {
    for (unsigned rate : {44100u, 48000u}) {
      measure(rate, false);
      measure(rate, true);
    }
  } catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
