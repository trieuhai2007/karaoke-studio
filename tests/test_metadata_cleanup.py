from server.admin_tools import clean_song_title_pro, extract_featured_artists
from server.lyrics import clean_song_title


def test_extract_featured_artists_vietnamese_and_english():
    t, a = extract_featured_artists("Nơi Này Có Anh (feat. ABC)", "Sơn Tùng M-TP")
    assert t == "Nơi Này Có Anh"
    assert a == "Sơn Tùng M-TP, ABC"

    t2, a2 = extract_featured_artists("Đếm Ngày Xa Em (cùng với Lou Hoàng)", "Only C")
    assert t2 == "Đếm Ngày Xa Em"
    assert a2 == "Only C, Lou Hoàng"

    # Không thêm trùng nếu đã có trong artist
    t3, a3 = extract_featured_artists("Bài Hát (feat. Lan)", "Minh, Lan")
    assert t3 == "Bài Hát"
    assert a3 == "Minh, Lan"


def test_clean_song_title_pro_moves_feat_and_strips_junk():
    t, a = clean_song_title_pro("Yêu Em Dài Lâu [Official MV] (cùng với MCK)", "tlinh - Topic")
    assert t == "Yêu Em Dài Lâu"
    assert a == "tlinh, MCK"


def test_clean_song_title_moves_feat_to_artist():
    t, a = clean_song_title("Sơn Tùng M-TP - Hãy Trao Cho Anh (feat. Snoop Dogg) [Official Music Video]")
    assert t == "Hãy Trao Cho Anh"
    assert a == "Sơn Tùng M-TP, Snoop Dogg"


def test_detect_song_category_uses_genre_and_avoids_stray_hanzi():
    from server.admin_tools import detect_song_category

    assert detect_song_category("Super Shy", "NewJeans", "", "", genre="K-Pop") == "kr"
    assert detect_song_category("Idol", "YOASOBI", "", "", genre="J-Pop") == "jp"
    assert detect_song_category("Waiting For You", "MONO", "", "", genre="V-Pop") == "vi"
    assert detect_song_category("Love Story", "Jay Chou", "", "", genre="Mandopop") == "cn"
    # Vietnamese song with 1 stray Hanzi in lyrics must stay 'vi'
    assert detect_song_category("Nơi Này Có Anh", "Sơn Tùng M-TP", "爱", "", genre="") == "vi"
