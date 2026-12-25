import xml.etree.ElementTree as ET

from server.lyrics import yaml_lyrics_to_ttml


def test_yaml_word_spacing_and_cjk_no_space():
    yml = """
lines:
  - start_ms: 1000
    words:
      - { text: "Từng", start_ms: 1000, end_ms: 1300 }
      - { text: "ngày", start_ms: 1300, end_ms: 1600 }
      - { text: "anh", start_ms: 1600, end_ms: 2000 }
  - start_ms: 3000
    words:
      - { text: "走", start_ms: 3000, end_ms: 3300 }
      - { text: "る", start_ms: 3300, end_ms: 3600 }
  - start_ms: 4000
    words:
      - { text: "beau", start_ms: 4000, end_ms: 4200 }
      - { text: "ti", start_ms: 4200, end_ms: 4400, join: true }
      - { text: "ful", start_ms: 4400, end_ms: 4700, join: true }
"""
    ttml = yaml_lyrics_to_ttml(yml)
    assert ttml
    assert 'itunes:timing="Word"' in ttml
    assert '>Từng</span> <span ' in ttml
    assert '>ngày</span> <span ' in ttml
    assert '>走</span><span ' in ttml
    assert '>beau</span><span ' in ttml
    ET.fromstring(ttml)


def test_yaml_doc_level_ms_detection_does_not_multiply_early_ms():
    yml = """
lines:
  - start: 500
    end: 1500
    words:
      - { word: "First", start: 500, end: 900 }
      - { word: "word", start: 900, end: 1500 }
  - start: 18500
    end: 21000
    text: "Later line"
"""
    ttml = yaml_lyrics_to_ttml(yml)
    assert 'begin="0.500"' in ttml
    assert 'end="0.900"' in ttml
    assert 'begin="18.500"' in ttml
    ET.fromstring(ttml)


def test_yaml_string_timestamps_and_overlap_sanitization():
    yml = """
lyrics:
  - begin: "00:10.000"
    syllables:
      - { text: "Second", begin: "00:10.000", end: "00:10.500" }
  - words:
      - { text: "One", start: "1.0s", end: "1.8s" }
      - { text: "Two", start: "1.5s", end: "2.0s" }
"""
    ttml = yaml_lyrics_to_ttml(yml)
    assert ttml
    # Out-of-order lines should be sorted chronologically (1.0s before 10.0s)
    assert ttml.index('begin="1.000"') < ttml.index('begin="10.000"')
    # Overlapping first word end (1.8s) clamped to second word start (1.5s)
    assert 'begin="1.000" end="1.500">One</span>' in ttml
    ET.fromstring(ttml)


def test_yaml_rich_features_bg_translation_roman_duet_sections():
    yml = """
metadata:
  duration: 120.0
lines:
  - part: "Verse 1"
    start: 2.0
    end: 5.0
    singer: "female"
    words:
      - { text: "Hello", start: 2.0, duration: 0.6 }
      - { text: "world", start: 2.7, duration: 0.8 }
    bg:
      - { text: "(yeah)", start: 3.6, end: 4.5 }
    translation: "Xin chào thế giới"
    romaji: "he-lo wo-rld"
  - part: "Chorus"
    start: 6.0
    text: "Chorus line"
"""
    ttml = yaml_lyrics_to_ttml(yml)
    assert 'itunes:songPart="Verse 1"' in ttml
    assert 'itunes:songPart="Chorus"' in ttml
    assert 'ttm:agent="v2"' in ttml
    assert 'ttm:role="x-bg"' in ttml
    assert 'ttm:role="x-translation">Xin chào thế giới</span>' in ttml
    assert 'ttm:role="x-roman">he-lo wo-rld</span>' in ttml
    ET.fromstring(ttml)


def test_yaml_top_level_list_and_invalid_inputs():
    yml = """
- time: 1.5
  text: "Line A"
- time: 4.0
  text: "Line B"
"""
    ttml = yaml_lyrics_to_ttml(yml)
    assert 'itunes:timing="Line"' in ttml
    assert 'begin="1.500" end="4.000"' in ttml
    ET.fromstring(ttml)
    assert yaml_lyrics_to_ttml("<tt></tt>") == ""
    assert yaml_lyrics_to_ttml('{"sentences": []}') == ""
    assert yaml_lyrics_to_ttml("just plain text") == ""
